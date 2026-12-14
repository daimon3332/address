import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import { Reader, type CityResponse } from 'mmdb-lib';
import type { ClientLocationInput } from './client-context';

const unpack = promisify(gunzip);
let reader: Reader<CityResponse> | undefined;

export const localIpLocation = (ip: string): ClientLocationInput | undefined => {
  const row = reader?.get(ip);
  if (!row?.country?.iso_code) return;
  return {
    country: row.country.iso_code, region: row.subdivisions?.[0]?.names?.en,
    regionCode: row.subdivisions?.[0]?.iso_code, city: row.city?.names?.en,
    latitude: row.location?.latitude, longitude: row.location?.longitude,
    timezone: row.location?.time_zone, accuracyRadiusKm: row.location?.accuracy_radius
  };
};

export const dbIpRelease = (html: string) => {
  const match = html.match(/https:\/\/download\.db-ip\.com\/free\/dbip-city-lite-(\d{4}-\d{2})\.mmdb\.gz/u);
  const checksum = match && [...html.slice(0, match.index).matchAll(/SHA1SUM<\/dt>\s*<dd[^>]*>([a-f0-9]{40})<\/dd>/gu)].at(-1)?.[1];
  if (!match || !checksum) throw new Error('DB-IP release metadata unavailable');
  return { url: match[0], checksum };
};

export const unpackDbIp = async (compressed: Buffer, checksum: string) => {
  const data = await unpack(compressed, { maxOutputLength: 512 * 1024 * 1024 });
  if (createHash('sha1').update(data).digest('hex') !== checksum) throw new Error('DB-IP checksum mismatch');
  return data;
};

const openCity = (data: Buffer) => {
  const next = new Reader<CityResponse>(data);
  if (!/city/iu.test(next.metadata.databaseType) || !next.get('8.8.8.8')?.country?.iso_code) throw new Error('Invalid city database');
  return next;
};

export const startDbIp = async (dataRoot: string) => {
  const directory = resolve(dataRoot, 'geoip');
  const file = resolve(directory, 'city.mmdb');
  try { reader = openCity(await readFile(file)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[db-ip] local database unreadable');
  }
  const update = async () => {
    const month = new Date().toISOString().slice(0, 7);
    if (reader && reader.metadata.buildEpoch.toISOString().slice(0, 7) >= month) return;
    const metadata = await fetch('https://db-ip.com/db/download/ip-to-city-lite', { signal: AbortSignal.timeout(30_000) });
    if (!metadata.ok) throw new Error(`DB-IP metadata: HTTP ${metadata.status}`);
    const release = dbIpRelease(await metadata.text());
    const download = await fetch(release.url, { signal: AbortSignal.timeout(300_000) });
    if (!download.ok) throw new Error(`DB-IP download: HTTP ${download.status}`);
    const compressed = Buffer.from(await download.arrayBuffer());
    const data = await unpackDbIp(compressed, release.checksum);
    const next = openCity(data);
    if (reader && next.metadata.buildEpoch <= reader.metadata.buildEpoch) return;
    await mkdir(directory, { recursive: true });
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temp, data, { flag: 'wx' });
      await rename(temp, file);
      reader = next;
    } finally { await rm(temp, { force: true }); }
  };
  const refresh = () => void update().catch((error) => console.warn('[db-ip] update failed', error.message));
  refresh();
  setInterval(refresh, 24 * 60 * 60_000).unref();
};
