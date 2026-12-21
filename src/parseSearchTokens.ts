const LatinReplacements = new Map([
  ['æ', 'ae'],
  ['œ', 'oe'],
  ['ß', 'ss'],
  ['ø', 'o'],
  ['ł', 'l'],
  ['đ', 'd'],
  ['ð', 'd'],
  ['þ', 'th'],
  ['ħ', 'h'],
  ['ı', 'i'],
  ['ŋ', 'n'],
  ['ƒ', 'f'],
  ['ⱳ', 'w'],
  ['ᶍ', 'x'],
  ['ᶆ', 'm'],
  ['ƚ', 'l'],
  ['ɇ', 'e'],
  ['ᵽ', 'p'],
  ['ɐ', 'a'],
  ['ǝ', 'e'],
  ['ȡ', 'd'],
]);

export default function parseSearchTokens(value: string): ReadonlyArray<string> {
  if (/^\p{ASCII}*$/u.test(value)) {
    return (
      value
        .toLowerCase()
        .replaceAll(/["']/gu, '')
        .match(/[a-z0-9]+|[&+]/gu) ?? []
    );
  }

  return (
    value
      .normalize('NFC')
      .toLowerCase()
      // Plain ASCII letters need no folding, but marks on them still do.
      .replaceAll(/[a-z]\p{M}+|(?![a-z])\p{Script=Latin}\p{M}*/gu, (letter) => {
        let result = '';
        for (const character of letter.normalize('NFKD').toLowerCase().replaceAll(/\p{M}/gu, '')) {
          result += LatinReplacements.get(character) ?? character;
        }
        return result;
      })
      .normalize('NFC')
      .replaceAll(/["'’‘]/gu, '')
      .match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}\u200c\u200d]*|[&+]/gu) || []
  );
}
