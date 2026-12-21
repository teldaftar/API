import { normalizePhoneModel } from './phone-model.util';

const key = (s: string) => normalizePhoneModel(s).key;
const label = (s: string) => normalizePhoneModel(s).label;

describe('normalizePhoneModel', () => {
  it('folds every spelling of one model to the same key', () => {
    const variants = [
      'iphone 11',
      'Iphone 11',
      'Iphone11',
      'IPHONE 11',
      'Iphone 11 128',
      'Iphone 11 64',
      'iPhone 11 64gb',
      'iPhone 11 128 GB qora',
      'Apple iPhone 11 (128GB) Black',
      'iphone 11/128',
      'iPhone-11 256gb LL/A',
      'Айфон 11 128',
      '  iphone   11  ',
    ];
    for (const v of variants) expect(key(v)).toBe('iphone 11');
    expect(label('Iphone11 128')).toBe('iPhone 11');
  });

  it('keeps model qualifiers apart', () => {
    expect(key('iPhone 11 Pro')).toBe('iphone 11 pro');
    expect(key('iphone 11 promax 256')).toBe('iphone 11 pro max');
    expect(key('iPhone 11 Pro Max')).toBe('iphone 11 pro max');
    expect(label('iphone 11 pro max 256')).toBe('iPhone 11 Pro Max');
    expect(key('iPhone 11')).not.toBe(key('iPhone 12'));
  });

  it('does not mistake a model number for storage', () => {
    expect(key('iPhone 16')).toBe('iphone 16');
    expect(key('iPhone 16 128')).toBe('iphone 16');
    expect(key('iPhone 8 64')).toBe('iphone 8');
    expect(key('iPhone 8 Plus')).toBe('iphone 8 plus');
    expect(key('iphone xr 64')).toBe('iphone xr');
    expect(label('iphone xr 64')).toBe('iPhone XR');
  });

  it('drops RAM/storage pairs and joins series codes', () => {
    expect(key('Samsung A54 8/256')).toBe(key('Galaxy A54'));
    expect(key('samsung a 54 128gb')).toBe(key('A54'));
    expect(label('samsung galaxy a54 8/128')).toBe('Samsung A54');
    expect(key('Redmi Note 13 Pro+ 8+256')).toBe('redmi note 13 pro plus');
    expect(key('Redmi Note 13 Pro Plus')).toBe('redmi note 13 pro plus');
    expect(label('redmi note 13 8 256')).toBe('Redmi Note 13');
    expect(label('Redmi 13c 4/128')).toBe('Redmi 13c');
    expect(label('S24 Ultra 12/256')).toBe('S24 Ultra');
  });

  it('falls back to the raw name when nothing is left', () => {
    expect(normalizePhoneModel('128gb')).toEqual({
      key: '128gb',
      label: '128gb',
    });
  });
});
