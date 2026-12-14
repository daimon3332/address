import { storedAddressPoolV2RowIsPublishable } from '../api/repositories/address-pool-v2';
import { countries } from '../../src/domain/countries';
import { refreshResidentialCoverage } from './residential-coverage.mjs';
import { activePoolCountries, addressPublicationSqlClause, ranksNeedRenumbering, refreshAddressGenerationIndex } from './generation-index.mjs';

const PUBLICATION_VALIDATION_REVISION = 'address-reader-v7-implausible-phrases';

const requestedCountries = (countryCodes) => [...new Set((countryCodes || [])
  .map((value) => String(value || '').toUpperCase()).filter((value) => /^[A-Z]{2}$/u.test(value)))];

const inactiveCountries = async (database) => (await database.prepare(`SELECT DISTINCT dataset.country_code
  FROM address_pool address
  JOIN address_pool_evidence evidence ON evidence.address_id=address.id
    AND evidence.is_current=1 AND evidence.evidence_type='address_existence'
  JOIN address_datasets dataset ON dataset.id=evidence.dataset_id AND dataset.status='active'
  JOIN address_sources source ON source.id=dataset.source_id
  WHERE address.active=0 AND (address.retired_at IS NULL OR address.retired_at NOT LIKE 'publication-validation:%')
    AND dataset.redistribution_allowed=1 AND source.redistribution_allowed=1
  ORDER BY dataset.country_code`).all()).results.map((row) => String(row.country_code));

const retireInvalidRows = async (database, rows, checkedAt) => {
  const invalidIds = rows.filter((row) => !storedAddressPoolV2RowIsPublishable(row, new Date(checkedAt)))
    .map((row) => row.id);
  for (let offset = 0; offset < invalidIds.length; offset += 500) {
    const batch = invalidIds.slice(offset, offset + 500);
    await database.prepare(`UPDATE address_pool SET active=0,retired_at=?
      WHERE id IN (${batch.map(() => '?').join(',')})`)
      .bind(`publication-validation:${PUBLICATION_VALIDATION_REVISION}:${checkedAt}`, ...batch).run();
  }
  return invalidIds;
};

const retireInvalidCountryRows = async (database, countryCode, checkedAt, limit = 2000) => {
  let lastId = '';
  let retired = 0;
  while (true) {
    const rows = (await database.prepare(`SELECT * FROM address_pool_runtime
      WHERE country_code=? AND id>? ORDER BY id LIMIT ?`).bind(countryCode, lastId, limit).all()).results;
    if (!rows.length) return retired;
    retired += (await retireInvalidRows(database, rows, checkedAt)).length;
    lastId = rows.at(-1).id;
  }
};

export const refreshCountryCounts = async (database, countryCode, checkedAt, { useGenerationIndex = false } = {}) => {
  const counts = await database.prepare(useGenerationIndex ? `SELECT COUNT(*) AS address_count,
    SUM(residential_ready) AS residential_count FROM address_generation_index WHERE country_code=? AND active=1`
    : `SELECT COUNT(*) AS address_count,
    SUM(CASE WHEN property_type IN ('residential','apartment') AND residential_evidence=1
      THEN 1 ELSE 0 END) AS residential_count
    FROM address_pool_runtime WHERE country_code=? AND ${addressPublicationSqlClause()}`)
    .bind(countryCode).first();
  const total = Number(counts?.address_count || 0);
  const residential = Number(counts?.residential_count || 0);
  const statements = [database.prepare(`INSERT INTO sync_country_state(country_code,address_count,residential_count,updated_at)
    VALUES (?,?,?,?) ON CONFLICT(country_code) DO UPDATE SET address_count=excluded.address_count,
      residential_count=excluded.residential_count,updated_at=excluded.updated_at`).bind(
    countryCode, total, residential, checkedAt
  )];
  if (countryCode !== 'CN') statements.push(database.prepare(`INSERT INTO admin_coverage_stats(
    node_key,parent_key,country_code,level,region_code,region_name,total_count,residential_count,ordinary_count,updated_at
  ) VALUES (?,'',?,0,?,?,?,?,?,?) ON CONFLICT(node_key) DO UPDATE SET
    total_count=excluded.total_count,residential_count=excluded.residential_count,
    ordinary_count=excluded.ordinary_count,updated_at=excluded.updated_at`).bind(
    countryCode, countryCode, countryCode, countries.find((country) => country.code === countryCode)?.name['zh-CN'] || countryCode,
    total, residential, total - residential, checkedAt
  ));
  await database.batch(statements);
};

// What a set of addresses contributes to its country's generation index.
export const generationIndexContribution = async (database, countryCode, addressIds) => {
  const contribution = { total: 0, residential: 0 };
  for (let offset = 0; offset < addressIds.length; offset += 500) {
    const batch = addressIds.slice(offset, offset + 500);
    const row = await database.prepare(`SELECT COUNT(*) AS total,COALESCE(SUM(residential_ready),0) AS residential
      FROM address_generation_index WHERE country_code=? AND active=1 AND address_id IN (${batch.map(() => '?').join(',')})`)
      .bind(countryCode, ...batch).first();
    contribution.total += Number(row?.total || 0);
    contribution.residential += Number(row?.residential || 0);
  }
  return contribution;
};

// Applies a batch's change to the published counts instead of recounting the country; a country without count rows is
// recounted, and reconcilePublishedPoolProjections corrects any drift.
export const adjustCountryCounts = async (database, countryCode, delta, checkedAt) => {
  if (!delta.total && !delta.residential) return;
  const state = await database.prepare(`UPDATE sync_country_state SET address_count=address_count+?,
    residential_count=residential_count+?,updated_at=? WHERE country_code=?`)
    .bind(delta.total, delta.residential, checkedAt, countryCode).run();
  const coverage = countryCode === 'CN' ? 1 : (await database.prepare(`UPDATE admin_coverage_stats SET total_count=total_count+?,
    residential_count=residential_count+?,ordinary_count=ordinary_count+?,updated_at=? WHERE node_key=? AND level=0`)
    .bind(delta.total, delta.residential, delta.total - delta.residential, checkedAt, countryCode).run()).meta.changes;
  if (!state.meta.changes || !coverage) await refreshCountryCounts(database, countryCode, checkedAt, { useGenerationIndex: true });
};

const generationRevision = (db, code) => db.prepare('SELECT version FROM address_pool_revisions WHERE kind=?')
  .bind(`generation:${code}`).first('version');

// A bounded page of active ids drives both checks. Never carry a partial count into a new generation.
export const scanPublishedCountry = async (db, code, revision, closing, limit = 5000) => {
  const key = `projection-v2:${code}`;
  const previous = JSON.parse(await db.prepare('SELECT value_json FROM translation_backfill_progress WHERE key=?')
    .bind(key).first('value_json') || '{}');
  if (previous.revision === revision && Date.now() - Date.parse(previous.completedAt) < 86_400_000) return null;
  const state = previous.revision === revision && previous.cursor && !previous.completedAt
    ? previous : { revision, cursor: '', total: 0, residential: 0, mismatched: 0 };
  const save = () => db.prepare(`INSERT INTO translation_backfill_progress(key,value_json,updated_at) VALUES (?,?,?)
    ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`)
    .bind(key, JSON.stringify(state), new Date().toISOString()).run();
  while (!closing()) {
    const page = await db.prepare(`WITH ids AS MATERIALIZED (
        SELECT id FROM address_pool WHERE country_code=? AND active=1 AND id>? ORDER BY id LIMIT ?
      ), facts AS MATERIALIZED (
        SELECT runtime.id,CASE WHEN runtime.property_type IN ('residential','apartment') AND runtime.residential_evidence=1 THEN 1 ELSE 0 END AS ready
        FROM ids JOIN address_pool_runtime runtime ON runtime.id=ids.id WHERE runtime.country_code=? AND ${addressPublicationSqlClause('runtime.')}
      ) SELECT (SELECT MAX(id) FROM ids) AS cursor,COUNT(*) AS total,SUM(facts.ready) AS residential,
          COUNT(*) FILTER (WHERE g.address_id IS NULL OR g.residential_ready<>facts.ready OR g.country_rank IS NULL
            OR (facts.ready=1 AND g.residential_rank IS NULL)) AS mismatched
        FROM facts LEFT JOIN address_generation_index g ON g.address_id=facts.id AND g.country_code=? AND g.active=1`)
      .bind(code, state.cursor, limit, code, code).first();
    if (await generationRevision(db, code) !== revision) return null;
    if (!page.cursor) return { ...state, complete: async () => { state.completedAt = new Date().toISOString(); await save(); } };
    state.cursor = page.cursor;
    for (const field of ['total', 'residential', 'mismatched']) state[field] += Number(page[field] || 0);
    await save();
  }
  return null;
};

export const reconcilePublishedPoolProjections = async (database, checkedAt = new Date().toISOString(), { closing } = {}) => {
  const countries = (await database.prepare(`SELECT country_code FROM sync_country_policies
    WHERE country_code<>'CN' ORDER BY country_code`).all()).results;
  const populated = await activePoolCountries(database);
  const reconciled = [];
  const failed = [];
  for (const { country_code: countryCode } of countries) {
    if (closing?.()) break;
    try {
      const revision = closing ? await generationRevision(database, countryCode) : null;
      const published = closing ? await scanPublishedCountry(database, countryCode, revision, closing)
        : !populated.has(countryCode) ? null : await database.prepare(`SELECT COUNT(DISTINCT id) AS total,
          COUNT(DISTINCT id) FILTER (WHERE property_type IN ('residential','apartment') AND residential_evidence=1) AS residential
        FROM address_pool_runtime WHERE country_code=? AND ${addressPublicationSqlClause()}`).bind(countryCode).first();
      if (closing && !published) continue;
      const indexed = await database.prepare(`SELECT COUNT(*) AS total,SUM(residential_ready) AS residential,MAX(country_rank) AS maximum_rank
        FROM address_generation_index WHERE country_code=? AND active=1`).bind(countryCode).first();
      const coverage = await database.prepare(`SELECT total_count,residential_count FROM admin_coverage_stats
        WHERE node_key=? AND level=0`).bind(countryCode).first();
      const state = await database.prepare(`SELECT address_count,residential_count FROM sync_country_state
        WHERE country_code=?`).bind(countryCode).first();
      const total = Number(published?.total || 0);
      const residential = Number(published?.residential || 0);
      if (closing && (closing() || await generationRevision(database, countryCode) !== revision)) continue;
      const staleIndex = published?.mismatched || Number(indexed?.total || 0) !== total
        || Number(indexed?.residential || 0) !== residential || ranksNeedRenumbering(indexed?.maximum_rank, total);
      if (staleIndex || Number(coverage?.total_count || 0) !== total || Number(state?.address_count || 0) !== total
        || Number(coverage?.residential_count || 0) !== residential || Number(state?.residential_count || 0) !== residential) {
        if (staleIndex) await refreshAddressGenerationIndex(database, countryCode);
        await refreshResidentialCoverage(database, countryCode, checkedAt);
        await refreshCountryCounts(database, countryCode, checkedAt, { useGenerationIndex: true });
        reconciled.push(countryCode);
      }
      await published?.complete?.();
    } catch (error) {
      failed.push(`${countryCode}:${error?.code || error?.message || error}`);
    }
  }
  if (failed.length) throw Object.assign(new Error(`Projection reconciliation failed for ${failed.join(', ')}`), { reconciled });
  return reconciled;
};

export const reconcilePublishedPool = async (database, countryCodes, checkedAt = new Date().toISOString()) => {
  const countries = requestedCountries(countryCodes);
  const validateActiveRows = countries.length > 0;
  if (!countries.length) countries.push(...await inactiveCountries(database));
  const results = [];
  for (const countryCode of countries) {
    const before = Number(await database.prepare(`SELECT COUNT(*) AS total FROM address_pool
      WHERE country_code=? AND active=1`).bind(countryCode).first('total') || 0);
    const result = await database.transaction(async (transaction) => {
      let activated = 0;
      let retired = 0;
      const activation = await transaction.prepare(`UPDATE address_pool SET active=1,retired_at=NULL
        WHERE country_code=? AND active=0
          AND (retired_at IS NULL OR retired_at NOT LIKE 'publication-validation:%') AND id IN (
          SELECT evidence.address_id FROM address_pool_evidence evidence
          JOIN address_datasets dataset ON dataset.id=evidence.dataset_id
          JOIN address_sources source ON source.id=dataset.source_id
          WHERE evidence.is_current=1 AND evidence.evidence_type='address_existence'
            AND dataset.status='active' AND dataset.country_code=?
            AND dataset.redistribution_allowed=1 AND source.redistribution_allowed=1
        ) RETURNING id`).bind(countryCode, countryCode).all();
      const activatedIds = activation.results.map((row) => row.id);
      activated = activatedIds.length;
      if (validateActiveRows) {
        retired = await retireInvalidCountryRows(transaction, countryCode, checkedAt);
      } else {
        for (let offset = 0; offset < activatedIds.length; offset += 500) {
          const batch = activatedIds.slice(offset, offset + 500);
          const rows = (await transaction.prepare(`SELECT * FROM address_pool_runtime
            WHERE id IN (${batch.map(() => '?').join(',')})`).bind(...batch).all()).results;
          retired += (await retireInvalidRows(transaction, rows, checkedAt)).length;
        }
      }
      const datasets = (await transaction.prepare(`SELECT id FROM address_datasets
        WHERE country_code=? AND status='active'`).bind(countryCode).all()).results;
      for (const dataset of datasets) {
        const activeCount = Number(await transaction.prepare(`SELECT COUNT(DISTINCT evidence.address_id) AS total
          FROM address_pool_evidence evidence JOIN address_pool address ON address.id=evidence.address_id
          JOIN address_datasets dataset ON dataset.id=evidence.dataset_id
          JOIN address_sources source ON source.id=dataset.source_id
          WHERE evidence.dataset_id=? AND evidence.is_current=1 AND address.active=1
            AND dataset.redistribution_allowed=1 AND source.redistribution_allowed=1`)
          .bind(dataset.id).first('total') || 0);
        await transaction.prepare('UPDATE address_datasets SET active_count=? WHERE id=?')
          .bind(activeCount, dataset.id).run();
      }
      await refreshAddressGenerationIndex(transaction, countryCode);
      await refreshCountryCounts(transaction, countryCode, checkedAt);
      return { activated, retired };
    });
    const { activated, retired } = result;
    const after = Number(await database.prepare(`SELECT COUNT(*) AS total FROM address_pool
      WHERE country_code=? AND active=1`).bind(countryCode).first('total') || 0);
    results.push({ countryCode, before, after, activated, retired });
  }
  return results;
};

export const validatePublishedPoolBatch = async (
  database,
  { checkedAt = new Date().toISOString(), limit = 2000 } = {}
) => {
  let state = await database.prepare(`SELECT revision,country_code,last_id,completed_at
    FROM publication_validation_state WHERE id=1`).first();
  if (!state || state.revision !== PUBLICATION_VALIDATION_REVISION) {
    state = { revision: PUBLICATION_VALIDATION_REVISION, country_code: '', last_id: '', completed_at: null };
    await database.prepare(`INSERT INTO publication_validation_state(
      id,revision,country_code,last_id,completed_at,updated_at
    ) VALUES (1,?,'','',NULL,?) ON CONFLICT(id) DO UPDATE SET
      revision=excluded.revision,country_code='',last_id='',completed_at=NULL,updated_at=excluded.updated_at`)
      .bind(PUBLICATION_VALIDATION_REVISION, checkedAt).run();
  }
  if (state.completed_at) return { completed: true, scanned: 0, retired: 0 };
  let countryCode = state.country_code;
  let lastId = state.last_id;
  if (!lastId) {
    countryCode = await database.prepare(`SELECT MIN(dataset.country_code) AS country_code
      FROM address_datasets dataset WHERE dataset.status='active' AND dataset.country_code>?`)
      .bind(countryCode).first('country_code');
    if (!countryCode) {
      await database.prepare(`UPDATE publication_validation_state SET completed_at=?,updated_at=? WHERE id=1`)
        .bind(checkedAt, checkedAt).run();
      return { completed: true, scanned: 0, retired: 0 };
    }
  }
  const rows = (await database.prepare(`SELECT * FROM address_pool_runtime
    WHERE country_code=? AND id>? ORDER BY id LIMIT ?`).bind(countryCode, lastId, limit).all()).results;
  if (!rows.length) {
    // Retired rows already left the index batch by batch, so a finished country only needs its counts refreshed.
    await refreshResidentialCoverage(database, countryCode, checkedAt);
    await refreshCountryCounts(database, countryCode, checkedAt);
    await database.prepare(`UPDATE publication_validation_state SET country_code=?,last_id='',updated_at=? WHERE id=1`)
      .bind(countryCode, checkedAt).run();
    return { completed: false, countryCode, countryCompleted: true, scanned: 0, retired: 0 };
  }
  const retiredIds = await database.transaction(async (transaction) => {
    const retiredIds = await retireInvalidRows(transaction, rows, checkedAt);
    await transaction.prepare(`UPDATE publication_validation_state SET country_code=?,last_id=?,updated_at=? WHERE id=1`)
      .bind(countryCode, rows.at(-1).id, checkedAt).run();
    return retiredIds;
  });
  if (retiredIds.length) await refreshAddressGenerationIndex(database, countryCode, { addressIds: retiredIds });
  return { completed: false, countryCode, scanned: rows.length, retired: retiredIds.length };
};
