import { describe, expect, it } from 'vitest';

import { moneyAmounts, type Currency } from '../src/pricing.js';

/** The amounts moneyAmounts reads in `text`, as [currency, value]. */
const read = (text: string) => moneyAmounts(text).map(({ currency, value }) => [currency, value] as [Currency, number]);

describe('moneyAmounts reads a number with a currency next to it', () => {
  it.each([
    // a sign before the number
    ['$1,200', 'USD', 1200],
    ['＄1,200', 'USD', 1200],
    ['US$1,200', 'USD', 1200],
    ['US $1,200', 'USD', 1200],
    ['U.S.$1,200', 'USD', 1200],
    ['$US1,200', 'USD', 1200],
    ['$US 1,200', 'USD', 1200],
    ['€1,200', 'EUR', 1200],
    ['£50', 'GBP', 50],
    ['$ 1,200', 'USD', 1200],
    // a sign, code or word after it
    ['1,200 USD', 'USD', 1200],
    ['1200USD', 'USD', 1200],
    ['1,200 EUR', 'EUR', 1200],
    ['1,200 dollars', 'USD', 1200],
    ['1 dollar', 'USD', 1],
    ['1,200 US dollars', 'USD', 1200],
    ['1,200 U.S. dollars', 'USD', 1200],
    ['1,200 United States dollars', 'USD', 1200],
    ['300 US-dollar fee', 'USD', 300],
    ['a 300-dollar fee', 'USD', 300],
    ['50 - USD', 'USD', 50],
    ['50 euros', 'EUR', 50],
    ['1 euro', 'EUR', 1],
    ['50$', 'USD', 50],
    ['50 $ per platform', 'USD', 50],
    ['50€', 'EUR', 50],
    ['50 £', 'GBP', 50],
    ['50 U.S.D.', 'USD', 50],
    ['50 US$', 'USD', 50],
    ['99¢', 'USD', 0.99],
    // thousands separators, decimals, k, scale words
    ['$1200', 'USD', 1200],
    ['$1,200.00', 'USD', 1200],
    ['$1,200.50', 'USD', 1200.5],
    ['$0.99', 'USD', 0.99],
    ['$0', 'USD', 0],
    ['$1,200,000', 'USD', 1_200_000],
    ['$1.2k', 'USD', 1200],
    ['$1.2K', 'USD', 1200],
    ['$1.2 k', 'USD', 1200],
    ['$1.2 K', 'USD', 1200],
    ['1.2k USD', 'USD', 1200],
    ['$1.2 million', 'USD', 1_200_000],
    ['$12 hundred', 'USD', 1200],
    ['12 hundred dollars', 'USD', 1200],
    ['1.2 thousand dollars', 'USD', 1200],
    ['$1.2 grand', 'USD', 1200],
    // thousands grouped by spaces or apostrophes
    ['$1 200', 'USD', 1200],
    ['$1\u00A0200', 'USD', 1200],
    ['$1\u202F200', 'USD', 1200],
    ['$1\u2009200', 'USD', 1200],
    ['$1\u2007200', 'USD', 1200],
    ["$1'200", 'USD', 1200],
    ['$1\u2019200', 'USD', 1200],
    ['$1 200 000', 'USD', 1_200_000],
    ['$12 345', 'USD', 12_345],
    ['$1 200,00', 'USD', 1200],
    ['$1 200.50', 'USD', 1200.5],
    ['1 200 USD', 'USD', 1200],
    ['1 200 $', 'USD', 1200],
    ['$1 350', 'USD', 1350],
    ['$50 000', 'USD', 50_000],
    // the end of a sentence
    ['It is $1,200.', 'USD', 1200],
    ['$1,200, $50 and $99', 'USD', 1200],
  ] as const)('%s', (text, currency, value) => {
    expect(read(text)[0]).toEqual([currency, value]);
  });

  it('reads every amount of a line, in order, with its line', () => {
    expect(moneyAmounts('Post sharing is $50 per platform,\nor $99 for a bundle of three; removal is three hundred dollars.')).toEqual([
      { raw: '$50', currency: 'USD', value: 50, line: 1 },
      { raw: '$99', currency: 'USD', value: 99, line: 2 },
      { raw: 'three hundred dollars', currency: 'USD', value: 300, line: 2 },
    ]);
  });

  it('a number between two signs belongs to the sign before it; a sign alone after a number is that number’s', () => {
    expect(read('3 $50 platforms')).toEqual([['USD', 50]]);
    expect(read('50 $ 60')).toEqual([['USD', 60]]);
    expect(read('$50 $')).toEqual([['USD', 50]]);
    expect(moneyAmounts('$50 $')[0].raw).toBe('$50 $');
  });

  it('a sign and a code of different currencies give one amount in each ("$50 EUR")', () => {
    expect(read('$50 EUR')).toEqual([
      ['USD', 50],
      ['EUR', 50],
    ]);
  });

  it('a European-style number is read with its value: "$1.200", "$1.200,00", "€1.200,50", "$50,00"', () => {
    expect(read('$1.200')).toEqual([['USD', 1200]]);
    expect(read('$1.200,00')).toEqual([['USD', 1200]]);
    expect(read('€1.200,50')).toEqual([['EUR', 1200.5]]);
    expect(read('$50,00')).toEqual([['USD', 50]]);
    expect(read('1.200.000 USD')).toEqual([['USD', 1_200_000]]);
    expect(read('$1.20')).toEqual([['USD', 1.2]]);
  });

  it('digits that are not one number are not read: "$1,20,0", "$1,2000", "$1.2.3", "$1,200,00", "$1,2k"', () => {
    for (const text of ['$1,20,0', '$1,2000', '$1.2.3', '$0.500,00', '$1,200,00', '$1,2k']) expect(read(text), text).toEqual([]);
  });

  it('an m after a number is not read as millions ("$1,200m" may mean a month): the number alone is read', () => {
    expect(read('$1,200m')).toEqual([['USD', 1200]]);
    expect(read('$2M')).toEqual([['USD', 2]]);
    expect(read('$1.5m')).toEqual([['USD', 1.5]]);
    expect(read('$1.2 million')).toEqual([['USD', 1_200_000]]);
  });

  it('a grouped number is read as far as its groups go: a group of other than three digits ends it', () => {
    expect(read('$1 2345')).toEqual([['USD', 1]]);
    expect(read('$1,200 2026 pricing')).toEqual([['USD', 1200]]);
    expect(read('$99 3 platforms')).toEqual([['USD', 99]]);
    expect(read('$1 200 30 days')).toEqual([['USD', 1200]]);
  });
});

describe('moneyAmounts normalizes a copy of the text first', () => {
  it.each([
    ['numeric entity &#36;', '&#36;1,200', 1200],
    ['hex entity &#x24;', '&#x24;1,200', 1200],
    ['padded entity &#036;', '&#036;300', 300],
    ['named entity &dollar;', '&dollar;99', 99],
    ['&dollar; in capitals', '&DOLLAR;99', 99],
    ['double-encoded &amp;#36;', '&amp;#36;50', 50],
    ['&nbsp; between the sign and the number', '$&nbsp;1,350', 1350],
    ['&nbsp; between the number and the code', '1,350&nbsp;USD', 1350],
    ['the full-width dollar as an entity', '&#65284;50', 50],
    ['Markdown bold on the number', '$**1,200**', 1200],
    ['Markdown bold on the sign', '**$**1,200', 1200],
    ['underscores', '$__50__', 50],
    ['an underscored sign', '_$_50', 50],
    ['strikethrough', '$~~50~~', 50],
    ['bold with a space', '**$ 50**', 50],
    ['bold number before USD', '**50** USD', 50],
    ['bold number before dollars', '**300** dollars', 300],
    ['<sup> around the sign', '<sup>$</sup>1,200', 1200],
    ['<sub> around the sign', '<sub>$</sub>50', 50],
    ['<sup> around the number', '$<sup>50</sup>', 50],
    ['<sup> and bold', '<sup>$</sup>**50**', 50],
    ['a full-width sign in <sup>', '<sup>＄</sup>50', 50],
    ['<span> with attributes', '<span class="price">$1,200</span>', 1200],
    ['<strong>, <b> and <em>', '<strong>$1,200</strong> <b>a</b> <em>month</em>', 1200],
    ['superscript cents', '$1,200<sup>00</sup>', 1200],
    ['a footnote number in <sup>', '$1,200<sup>1</sup>/mo', 1200],
    ['cents in a <span>', '$1,200<span class="cents">.00</span>', 1200],
    ['a Markdown link around the amount', '[$1,200 a month](/pricing)', 1200],
    ['a soft hyphen inside', '$1\u00AD,200', 1200],
    ['a zero-width space inside', '$\u200B1,200', 1200],
    ['a word joiner inside', '1,200\u2060 USD', 1200],
    ['a no-break space', '$\u00A01,200', 1200],
    ['a narrow no-break space', '1,200\u202FUSD', 1200],
    ['a tab', '$\t1,200', 1200],
    ['&nbsp; as the thousands separator', '$1&nbsp;200', 1200],
    ['&#8201; (a thin space) as the thousands separator', '$1&#8201;200', 1200],
    ['a <wbr> inside the number', '$1,<wbr>200', 1200],
    ['a full-width comma', '$1\uFF0C200', 1200],
  ] as const)('%s: %s', (_what, text, value) => {
    expect(read(text)).toEqual([['USD', value]]);
  });

  it('pounds are read from the sign only: "GBP" is Google Business Profile on this site', () => {
    expect(read('£50 or GBP 50 or 50 GBP')).toEqual([['GBP', 50]]);
  });

  it('the euro and pound entities', () => {
    expect(read('&euro;50, &pound;50')).toEqual([
      ['EUR', 50],
      ['GBP', 50],
    ]);
  });

  it('keeps the text’s lines, so the line is the text’s own (a line break written as an entity stays on its line; a <br> is not a line)', () => {
    const text = 'one\ntwo &#10; three\n<br>\nA <br> B\n**$** 1,350';
    expect(moneyAmounts(text)).toEqual([{ raw: '$ 1,350', currency: 'USD', value: 1350, line: 5 }]);
  });
});

describe('moneyAmounts reads a currency on the number’s own line only', () => {
  it.each([
    ['a "USD" label line under the price', '### GBP Lite\n\n$1,200/mo\nUSD\n\n12-month agreement. Deposit to start.', [1200]],
    ['a "**USD**" label line', '$1,200/mo\n**USD**\n\n12-month agreement.', [1200]],
    ['a "U.S.D." label line', '$1,200/mo\nU.S.D.\n\n12-month agreement.', [1200]],
    ['a "> USD" label line in a blockquote', '> $1,200/mo\n> USD\n> 12-month agreement.', [1200]],
    ['"All prices in US$" over a numbered heading', 'All prices in US$\n\n01 / THE THREE TIERS', []],
    ['a numbered list after "in US$"', 'Our add-on prices, in US$\n\n1. Post sharing is $50 per platform.', [50]],
    ['a numbered list after a lone "USD"', 'USD\n\n1. Post sharing is $50 per platform.', [50]],
    ['"in US$" over a count', '$1,200/mo, in US$\n~12 posts a month', [1200]],
    ['a heading ending in "$" over a count', '## WHAT YOU GET FOR YOUR $\n\n12 posts a month on GBP Lite.', []],
    ['"USD" over the terms line', 'USD\n12-month agreement', []],
    ['a "USD" note, a <br>, then the terms', '$1,200 a month, USD<br>12-month agreement.', [1200]],
    ['"$1,200 USD", a <br>, then the terms', '- GBP Lite: $1,200 USD<br>12-month agreement', [1200]],
    ['a trailing sign before a <br>', '1,200$<br>12-month agreement.', [1200]],
    ['a trailing sign alone at the end of its line', '1,200 $\n\n12-month agreement.', [1200]],
    ['"<small>USD</small>" before a count', '- GBP Lite: $1,200 a month <small>USD</small> 12-month agreement', [1200]],
    ['"billed in USD *12 months*"', '- GBP Lite: $1,200 a month, billed in USD *12 months* at a time', [1200]],
    ['an amount split over lines: "$" / "1,200"', 'Plans start at\n\n$\n\n1,200\n\na month.', []],
    ['a sign at the end of a line, the number on the next', 'Price: $\n1,350/mo', []],
    ['a <br> between the sign and the number', '$<br>1,200', []],
    ['a sign in <sup> alone on its line', '<sup>$</sup>\n\n1,200', []],
  ] as const)('%s', (_what, text, values) => {
    expect(moneyAmounts(text).map((a) => a.value)).toEqual(values);
  });

  it('a code before a number is not read ("USD 1,200", "EUR 50", "U.S.D. 1,200"); after it, it is', () => {
    for (const text of ['USD 1,200', 'usd1200', 'U.S.D. 1,200', 'EUR 50', 'USD 1 200']) expect(read(text), text).toEqual([]);
    expect(read('1,200 USD')).toEqual([['USD', 1200]]);
  });

  it.each([
    ['- Bundle of 3 — US$99', [99]],
    ['- Bundle of 3 — USD 99', []],
    ['- Bundle of 3 – US$99', [99]],
    ['- Bundle of 3 - US$99', [99]],
    ['- Bundle of 3 US$99', [99]],
    ['- Bundle of 3 — U.S.D. 99', []],
    ['- Option 1 — USD 50 per platform', []],
    ['TIER 01 — US$1,200/mo', [1200]],
    ['TIER 01 — USD 1,200/mo', []],
    ['- GBP Lite, tier 1 — US$1,200 a month', [1200]],
    ['- Bundle of three — USD 99', []],
    ['Option one — USD 50 per platform', []],
    ['TIER ONE — EUR 1,200/mo', []],
    ['Top 3 — US$99', [99]],
  ] as const)('a code with a number after it on its line is not the currency of the number before it: %s', (text, values) => {
    expect(moneyAmounts(text).map((a) => a.value)).toEqual(values);
  });

  it('a code after a number with no number after it on its line is still read; a currency word always is', () => {
    expect(read('Bundle of three: 99 USD.')).toEqual([['USD', 99]]);
    expect(read('99 USD, or 50 EUR')).toEqual([
      ['USD', 99],
      ['EUR', 50],
    ]);
    expect(read('1,200 USD 12-month agreement')).toEqual([]);
    expect(read('1,200 dollars 12-month agreement')).toEqual([['USD', 1200]]);
    expect(read('ninety-nine dollars 3 times')).toEqual([['USD', 99]]);
  });
});

describe('moneyAmounts reads spelled-out amounts before dollars, USD, EUR, euros or cents', () => {
  it.each([
    ['zero dollars', 0],
    ['a zero-dollar setup fee', 0],
    ['one dollar', 1],
    ['nineteen dollars', 19],
    ['twenty dollars', 20],
    ['ninety-nine dollars', 99],
    ['ninety nine dollars', 99],
    ['three hundred dollars', 300],
    ['one hundred dollars', 100],
    ['a hundred and fifty dollars', 150],
    ['one hundred and fifty dollars', 150],
    ['twelve hundred dollars', 1200],
    ['Twelve Hundred Dollars', 1200],
    ['TWELVE HUNDRED DOLLARS', 1200],
    ['twelve-hundred-dollar plan', 1200],
    ['thirteen hundred fifty dollars', 1350],
    ['one thousand two hundred dollars', 1200],
    ['one thousand and two hundred dollars', 1200],
    ['one thousand, two hundred dollars', 1200],
    ['one thousand dollars', 1000],
    ['one thousand and fifty dollars', 1050],
    ['one hundred and twenty thousand dollars', 120_000],
    ['twelve hundred thousand dollars', 1_200_000],
    ['two million dollars', 2_000_000],
    ['three hundred US dollars', 300],
    ['fifty U.S. dollars', 50],
    ['fifty United States dollars', 50],
  ] as const)('%s', (text, value) => {
    expect(read(text)).toEqual([['USD', value]]);
  });

  it('before USD, EUR and euros', () => {
    expect(read('fifty USD')).toEqual([['USD', 50]]);
    expect(read('ninety-nine usd')).toEqual([['USD', 99]]);
    expect(read('fifty EUR')).toEqual([['EUR', 50]]);
    expect(read('fifty euros')).toEqual([['EUR', 50]]);
  });

  it('raw is the words and the currency word', () => {
    expect(moneyAmounts('Removal is three hundred US dollars, one time.')).toEqual([{ raw: 'three hundred US dollars', currency: 'USD', value: 300, line: 1 }]);
  });

  it.each([
    ['two fifty dollars', 'two words that are not one number'],
    ['one two dollars', 'two units'],
    ['twenty twenty dollars', 'two tens'],
    ['fifty fifteen dollars', 'a teen after a ten'],
    ['thousand thousand dollars', 'the same scale twice'],
    ['two hundred hundred dollars', '"hundred" twice'],
    ['one point two thousand dollars', 'a decimal in words'],
    ['fifty and ninety-nine dollars', 'two numbers joined by "and"'],
    ['the million-dollar question', 'a scale word alone, mostly an idiom'],
    ['look like a million dollars', 'a scale word alone'],
    ['a hundred-dollar idea', 'a scale word alone'],
    ['a thousand dollars', 'a scale word alone'],
  ])('words it cannot read as one number are not read: %s (%s)', (text) => {
    expect(read(text)).toEqual([]);
  });

  it('number words after digits are read with the digits ("12 hundred dollars"), never again on their own', () => {
    expect(read('12 hundred dollars')).toEqual([['USD', 1200]]);
  });
});

describe('moneyAmounts never reads a number with no currency next to it', () => {
  it.each([
    '12 posts a month',
    '1,000 searches tracked',
    '100+ review replies a month',
    'Up to 100 review replies a month',
    '144 a year, 12 a month',
    '**16,129**\n\ncompetitor locations',
    '3 of 81 tested locations',
    '12-month agreement',
    '5.0 on Google',
    'We’re [5.0 on Google](https://www.google.com/maps?cid=9171390678750910385) .',
    'https://example.com/USD1200/pricing',
    '<https://example.com/$50>',
    '100%',
    '0% → 28.9%',
    '24/7',
    'December 31, 2026',
    '(856) 280-9614',
    '15 × 15 grid, 15-mile radius',
    'Map data © Google.',
    'Prices in USD\n1,000 searches a month',
    '1,000 searches\n\n$',
    '50 percent',
    '5 centimeters',
    'a few dollars',
    'hundreds of dollars',
    '12 GBP posts a month',
    'GBP 3-pack visibility',
    'Removal is GBP 300 one time.',
    'our two cents',
    '99 cents',
    'a one-time fee',
    'dollars',
    '$',
    'USD',
  ])('%s', (text) => {
    expect(read(text)).toEqual([]);
  });

  it('today’s /pricing amounts: $1,200 on lines 3, 16, 20, 25, 99 and 571, $50 and $99 on 529 and 591, $300 on 533 (and no other)', async () => {
    const { FIXTURE } = await import('./fixtures.js');
    expect(moneyAmounts(FIXTURE.pricing).map(({ raw, value, line }) => `${line}:${raw}=${value}`)).toEqual([
      '3:$1,200=1200',
      '16:$1,200=1200',
      '20:$1,200=1200',
      '25:$1,200=1200',
      '99:$1,200=1200',
      '529:$50=50',
      '529:$99=99',
      '533:$300=300',
      '571:$1,200=1200',
      '591:$50=50',
      '591:$99=99',
    ]);
    expect(moneyAmounts(FIXTURE.skill).map(({ raw, line }) => `${line}:${raw}`)).toEqual(['25:$1,200']);
  });
});

describe('moneyAmounts runs in linear time', () => {
  /** 20 kB inputs built to make a backtracking reader slow. */
  const KB20 = 20_000;
  const fill = (unit: string) => unit.repeat(Math.ceil(KB20 / unit.length)).slice(0, KB20);
  const INPUTS: [string, string][] = [
    ['digits', fill('1')],
    ['digits and commas', fill('1,')],
    ['digits and periods', fill('1.')],
    ['dollar signs', fill('$')],
    ['signed numbers', fill('$1 ')],
    ['numbers and spaces, a code at the end', `${fill('1 ')}USD`],
    ['spaces, then a number', `$${' '.repeat(KB20)}1`],
    ['line breaks between a sign and a number', `$${'\n'.repeat(KB20)}1`],
    ['line breaks between a code and a number', `USD${'\n'.repeat(KB20)}1`],
    ['commas between two digits', `1${','.repeat(KB20 - 2)}1`],
    ['periods between two digits', `1${'.'.repeat(KB20 - 2)}1`],
    ['periods and commas between two digits', `1${'.,'.repeat(KB20 / 2 - 1)}1`],
    ['a sign, then commas between two digits', `$1${','.repeat(KB20 - 3)}1`],
    ['groups of three digits and spaces', fill('000 ')],
    ['groups of three digits and apostrophes', fill("000'")],
    ['spaced k suffixes', fill('$1 k ')],
    ['"grand" after numbers', fill('$1 grand ')],
    ['line break tags', fill('$1<br>')],
    ['number words, then dollars', `${fill('one ')}dollars`],
    ['number words with "and", then dollars', `${fill('one and ')}dollars`],
    ['"and" repeated, then a number word and dollars', `${fill('and ')}fifty dollars`],
    ['hyphens between number words', `${fill('one-')}dollars`],
    ['"twelve hundred" repeated, then dollars', `${fill('twelve hundred ')}dollars`],
    ['scale words, then dollars', `${fill('thousand, ')}dollars`],
    ['currency words', fill('dollars ')],
    ['US dollars', fill('US dollars ')],
    ['ampersands', fill('&')],
    ['entity starts', fill('&#')],
    ['hex entity starts', fill('&#x')],
    ['unclosed named entities', fill('&dollar')],
    ['tag starts', fill('<')],
    ['unclosed spans', fill('<span ')],
    ['sup tags around a sign', `${fill('<sup>$</sup>')}50`],
    ['brackets', fill('[')],
    ['link target starts', fill('](')],
    ['unclosed link targets', fill('[a](b')],
    ['URL starts', fill('http://')],
    ['emphasis', fill('*_~')],
    ['hyphens after a number', `1${fill('-')}`],
    ['hyphenated numbers', fill('1-')],
    ['k suffixes', fill('$1k ')],
    ['colons and numbers', fill('Price: 1,000 ')],
    ['soft hyphens', fill('$\u00AD')],
  ];
  it.each(INPUTS)('%s: under 50 ms', (_what, text) => {
    // The best of three runs, so a loaded machine does not decide it.
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      moneyAmounts(text);
      best = Math.min(best, performance.now() - t0);
    }
    expect(best).toBeLessThan(50);
  });
});
