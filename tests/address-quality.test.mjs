import { describe, expect, it } from 'vitest';
import {
  addressQualitySqlClause,
  countryAddressPolicies,
  isPlaceholderStreet,
  normalizeAddressFacts,
  normalizePostcode,
  validateAddressQuality
} from '../src/domain/address-quality.mjs';

const base = {
  houseNumber: '12', street: 'Main Street', locality: 'Example City', district: 'Central',
  admin1: 'Example State', postcode: '12345'
};
const validPostcodes = {
  US: '19103', CA: 'K1A 0B1', MX: '01000', GB: 'SW1A 1AA', DE: '10115', FR: '75001',
  IT: '00118', ES: '28001', NL: '1012 AB', JP: '100-0001', CN: '', HK: '', TW: '100',
  KR: '03001', SG: '018989', MY: '50000', TH: '10110', PH: '1000', VN: '10000',
  TR: '34000', SA: '12345', IN: '110001', AU: '2000', BR: '01001-000', NG: '100001',
  ZA: '8001', RU: '101000'
};

describe('country address quality gate', () => {
  it('requires a real six-digit Singapore postcode without changing Hong Kong', () => {
    for (const matchLevel of ['premise', 'street']) {
      const components = { houseNumber: matchLevel === 'street' ? '' : '1', street: 'Fixture Road', postcode: '' };
      expect(validateAddressQuality({ countryCode: 'SG', components, matchLevel }).reasons).toContain('missing_postcode');
      expect(validateAddressQuality({ countryCode: 'SG', components: { ...components, postcode: '12345' }, matchLevel }).reasons).toContain('missing_postcode');
      expect(validateAddressQuality({ countryCode: 'SG', components: { ...components, postcode: '018989' }, matchLevel }).valid).toBe(true);
    }
    expect(validateAddressQuality({ countryCode: 'HK', components: { ...base, postcode: '' } }).valid).toBe(true);
  });
  it.each([
    ['广东省', '东莞市'], ['广东省', '中山市'], ['海南省', '儋州市'], ['海南省', '文昌市'],
    ['湖北省', '仙桃市'], ['河南省', '济源市'], ['甘肃省', '嘉峪关市'], ['新疆维吾尔自治区', '石河子市']
  ])('recognizes the documented direct-admin hierarchy %s / %s', (admin1, locality) => {
    expect(validateAddressQuality({ countryCode: 'CN', components: {
      ...base, admin1, locality, district: locality, street: '文化路', houseNumber: '18号', postcode: '523000'
    } }).valid).toBe(true);
  });

  it.each([['广东省', '广州市'], ['海南省', '海口市'], ['河北省', '东莞市']])(
    'still rejects unsupported duplicate administration %s / %s', (admin1, locality) => {
      expect(validateAddressQuality({ countryCode: 'CN', components: { ...base, admin1, locality, district: locality } }).reasons)
        .toContain('duplicate_locality_district');
    });

  it.each(Object.entries(countryAddressPolicies))('enforces every declared field for %s', (countryCode, policy) => {
    const native = {
      JP: { admin1: '東京都', locality: '新宿区', district: '西新宿', street: '西新宿二丁目' },
      TW: { admin1: '臺北市', locality: '中正區', district: '', street: '忠孝東路' }
    }[countryCode] || {};
    const components = { ...base, ...native, postcode: validPostcodes[countryCode] };
    expect(validateAddressQuality({ countryCode, components }).valid).toBe(true);
    const required = {
      admin1: ['admin1', 'missing_admin1'], locality: ['locality', 'missing_locality'],
      district: ['district', 'missing_district'], postcode: ['postcode', 'missing_postcode']
    };
    for (const [rule, [field, reason]] of Object.entries(required)) {
      if (!policy[rule]) continue;
      const missing = { ...components, [field]: '' };
      if (field === 'locality') missing.postalLocality = '';
      expect(validateAddressQuality({ countryCode, components: missing }).reasons).toContain(reason);
    }
  });

  it.each([
    ['DE', { ...base, locality: '', postcode: '' }, 'missing_locality'],
    ['MX', { ...base, district: '', postcode: '' }, 'missing_district'],
    ['US', { ...base, admin1: '', postcode: '' }, 'missing_admin1']
  ])('rejects incomplete %s records', (countryCode, components, reason) => {
    expect(validateAddressQuality({ countryCode, components })).toMatchObject({ valid: false, reasons: expect.arrayContaining([reason]) });
  });

  it.each([
    ['DE', { ...base, admin1: '', district: '', postcode: 'ABCDE' }],
    ['IN', { ...base, postcode: '012345' }],
    ['US', { ...base, postcode: '1234' }],
    ['VN', { ...base, postcode: '100000' }]
  ])('clears an invalid %s postcode and rejects the address unless an import defers it to inference', (countryCode, components) => {
    expect(validateAddressQuality({ countryCode, components })).toMatchObject({
      valid: false, components: { postcode: '' }, reasons: expect.arrayContaining(['missing_postcode'])
    });
    expect(validateAddressQuality({ countryCode, components, requirePostcode: false }))
      .toMatchObject({ valid: true, components: { postcode: '' } });
  });

  it('does not require a postcode in Hong Kong', () => {
    expect(validateAddressQuality({ countryCode: 'HK', components: { ...base, admin1: '', district: '', postcode: '' } }).reasons)
      .not.toContain('missing_postcode');
  });

  it('normalizes local-script postcode digits and keeps China postcodes strict', () => {
    expect(validateAddressQuality({ countryCode: 'SA', components: { ...base, postcode: '١٢٣٤٥' } }).components.postcode).toBe('12345');
    expect(validateAddressQuality({ countryCode: 'TH', components: { ...base, postcode: '๑๐๓๓๐' } }).components.postcode).toBe('10330');
    expect(validateAddressQuality({ countryCode: 'CN', components: { ...base, buildingName: '光明小区', postcode: '1234' } }).reasons)
      .toContain('invalid_postcode');
  });

  it('rejects CJK names whose source lost a character but keeps question marks in Latin names', () => {
    const taiwan = { ...base, admin1: '臺北市', locality: '中正區', district: '', postcode: '100' };
    for (const street of ['?榔路', '興化?路', '中�路']) {
      expect(validateAddressQuality({ countryCode: 'TW', components: { ...taiwan, street } }).reasons).toContain('corrupted_text');
    }
    expect(validateAddressQuality({ countryCode: 'TW', components: { ...taiwan, street: '檳榔路' } }).reasons).not.toContain('corrupted_text');
    expect(validateAddressQuality({ countryCode: 'NG', components: { ...base, buildingName: 'Why? Mart', postcode: '' } }).reasons)
      .not.toContain('corrupted_text');
  });

  it('rejects geocoder placeholder street names but keeps real names that contain those words', () => {
    for (const street of ['Unnamed Road', 'Đường không tên', 'Đường Chưa Đặt Tên', 'ถนนไม่มีชื่อ', 'Calle sin nombre', 'Rua Sem Denominação', 'İsimsiz Sokak', 'طريق بدون اسم']) {
      expect(isPlaceholderStreet(street)).toBe(true);
      expect(validateAddressQuality({ countryCode: 'NG', components: { ...base, street, postcode: '' } }).reasons).toContain('placeholder_street');
    }
    for (const street of ['Unnamed Valley Road', 'Sin Nombre Avenue', 'İnönü Caddesi', 'Main Road']) expect(isPlaceholderStreet(street)).toBe(false);
    expect(addressQualitySqlClause()).toContain("'unnamed road'");
  });

  it('accepts complete German, Indian and US records', () => {
    expect(validateAddressQuality({ countryCode: 'DE', components: { ...base, admin1: '', district: '', postcode: '10115' } }).valid).toBe(true);
    expect(validateAddressQuality({ countryCode: 'IN', components: { ...base, postcode: '110001' } }).valid).toBe(true);
    for (const countryCode of ['IN', 'BR', 'NG', 'ZA', 'PH', 'TR', 'KR', 'TH', 'SA']) {
      expect(validateAddressQuality({ countryCode, components: { ...base, district: '', postcode: '' } }).reasons).not.toContain('missing_district');
    }
    expect(validateAddressQuality({ countryCode: 'US', components: { ...base, district: '', postcode: '19103' } }).valid).toBe(true);
    expect(validateAddressQuality({ countryCode: 'US', components: { ...base, district: '', postcode: '39466', houseNumber: 'PINE ST' } }).reasons)
      .toContain('invalid_house_number');
  });

  it('rejects a postal locality that is only the street name', () => {
    const result = validateAddressQuality({ countryCode: 'GB', components: {
      houseNumber: '10', street: 'High Street', locality: '', postalLocality: 'High Street', postcode: 'SW1A 1AA'
    } });
    expect(result.valid).toBe(false);
    expect(result.reasons).toContain('street_matches_administration');
  });

  it('accepts the current two-level Vietnam hierarchy without a legacy district', () => {
    expect(validateAddressQuality({
      countryCode: 'VN',
      components: {
        houseNumber: '10', street: 'Đường Lê Lợi', locality: 'Phường Bến Thành',
        district: '', admin1: 'Thành phố Hồ Chí Minh', postcode: '70000'
      }
    }).valid).toBe(true);
  });

  it('accepts a Korean land-lot address whose neighborhood is the address line', () => {
    const components = {
      houseNumber: '71', street: '내수동', buildingName: '경희궁의아침2단지',
      locality: '종로구', district: '내수동', admin1: '서울특별시', postcode: '03174'
    };
    expect(validateAddressQuality({
      countryCode: 'KR', components, latitude: 37.57435296, longitude: 126.97178982
    }).valid).toBe(true);
    const numberedDong = { ...components, street: '신포동1가', district: '신포동1가', locality: '창원시 마산합포구', admin1: '경상남도' };
    expect(validateAddressQuality({ countryCode: 'KR', components: numberedDong }).valid).toBe(true);
    expect(validateAddressQuality({ countryCode: 'KR', components: { ...numberedDong, street: '마산합포구', district: '마산합포구' } }).reasons)
      .toContain('street_matches_administration');
  });

  it('only performs deterministic postcode formatting', () => {
    expect(normalizePostcode('CA', 'k1a0b1')).toBe('K1A 0B1');
    expect(normalizePostcode('GB', 'sw1a1aa')).toBe('SW1A 1AA');
    expect(normalizePostcode('JP', '1000001')).toBe('100-0001');
    expect(normalizePostcode('BR', '01001000')).toBe('01001-000');
  });

  it('drops numeric building names without inventing source units', () => {
    expect(normalizeAddressFacts('US', { ...base, buildingName: '3' })).not.toHaveProperty('unit');
    expect(normalizeAddressFacts('US', { ...base, buildingName: '3' })).not.toHaveProperty('buildingName');
  });

  it('preserves Chinese community names starting with digits but not bare building numbers', () => {
    const check = (buildingName) => validateAddressQuality({ countryCode: 'CN', components: {
      admin1: '江苏省', locality: '南京市', district: '鼓楼区', postcode: '210000', buildingName
    } });
    expect(check('123测试小区')).toMatchObject({ valid: true, components: { buildingName: '123测试小区' } });
    for (const name of ['123', '123A', '123号楼', '5栋2单元']) expect(check(name).valid).toBe(false);
  });

  it.each([
    ['JP', { ...base, admin1: '東京都', locality: '東京都', district: '西新宿', street: '西新宿二丁目', postcode: '100-0001' }, 'duplicate_admin1_locality'],
    ['JP', { ...base, admin1: 'Tokyo', locality: 'Shinjuku', district: 'Nishi', postcode: '100-0001' }, 'invalid_japanese_script'],
    ['JP', { ...base, admin1: '東京都', locality: '新宿区', district: '西新宿', street: '西新宿二丁目', postcode: '100-0001' }, null],
    ['TW', { ...base, admin1: '臺北市', locality: '中正區', district: '', street: '忠孝東路', postcode: '100' }, null],
    ['TW', { ...base, admin1: '臺北', locality: '中正', district: '', street: '忠孝東路', postcode: '100' }, 'invalid_taiwan_admin1'],
    ['DE', { ...base, admin1: '', locality: 'Berlin', district: '', street: '123', postcode: '10115' }, 'invalid_street_name']
  ])('applies native hierarchy rules for %s', (countryCode, components, reason) => {
    const result = validateAddressQuality({ countryCode, components });
    if (reason) expect(result.reasons).toContain(reason);
    else expect(result.valid).toBe(true);
  });

  it('rejects priority-country coordinates outside the country envelope', () => {
    expect(validateAddressQuality({
      countryCode: 'FR', components: { ...base, locality: 'Paris', postcode: '75001' },
      latitude: 39.9, longitude: 116.4
    }).reasons).toContain('coordinates_outside_country');
  });

  it.each(['CA', 'GB', 'AU', 'IN'])('rejects mainland China coordinates for %s', (countryCode) => {
    expect(validateAddressQuality({
      countryCode, components: { ...base, postcode: validPostcodes[countryCode] }, latitude: 35, longitude: 120
    }).reasons).toContain('coordinates_outside_country');
  });

  it('rejects Hong Kong coordinates outside its territory and drops non-existent postcodes', () => {
    const components = {
      houseNumber: '8號', street: '正德街', locality: '深水埗區', admin1: '九龍', postcode: ''
    };
    expect(validateAddressQuality({ countryCode: 'HK', components, latitude: 22.33, longitude: 114.16 }).valid).toBe(true);
    expect(validateAddressQuality({ countryCode: 'HK', components, latitude: 39.9, longitude: 116.4 }).reasons)
      .toContain('coordinates_outside_country');
    expect(validateAddressQuality({ countryCode: 'HK', components: { ...components, postcode: '999077' } }).components.postcode)
      .toBe('');
  });

  it('accepts French overseas coordinates without opening a cross-ocean envelope', () => {
    const components = { ...base, locality: 'Saint-Denis', postcode: '97400', street: 'Rue de Paris' };
    expect(validateAddressQuality({ countryCode: 'FR', components, latitude: -20.88, longitude: 55.45 }).valid).toBe(true);
    expect(validateAddressQuality({ countryCode: 'FR', components, latitude: 20, longitude: -20 }).reasons)
      .toContain('coordinates_outside_country');
  });

  it('requires a postcode in the SQL read gate everywhere except Hong Kong', () => {
    const clause = addressQualitySqlClause('pool.');
    const group = (code) => clause.split('pool.country_code IN (').slice(1)
      .find((part) => part.split(')')[0].includes(`'${code}'`));
    for (const code of ['US', 'GB', 'IT', 'CA', 'CN']) expect(group(code)).toContain("trim(pool.postcode) <> ''");
    expect(group('HK')).not.toContain('pool.postcode');
  });

  it('applies the same country coordinate envelope to SQL publication gates', () => {
    const clause = addressQualitySqlClause('pool.');
    expect(clause).toContain('pool.longitude BETWEEN -180 AND -64 AND pool.latitude BETWEEN 17 AND 72');
    expect(clause).toContain('pool.longitude BETWEEN 44.9 AND 45.4 AND pool.latitude BETWEEN -13.1 AND -12.5');
  });
});
