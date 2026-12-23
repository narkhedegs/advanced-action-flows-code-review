// Finds how a flow's code uses `connections`, `http` and `fetch`.
//
// This is a readable static scan, not a JavaScript parser. It first blanks out comments, string
// literals and regular expression literals, then searches the rest with regular expressions. It
// cannot follow aliases, computed names or code built at run time. Anything it cannot read as
// `connections.<name>` or `connections["<name>"]` is reported as dynamic access for a person to review.

export interface Finding {
  line: number;
  text: string;
}

interface ConnectionAccess {
  line: number;
  // Undefined when the name cannot be read from the code.
  name: string | undefined;
}

const identifier = "[A-Za-z_$][\\w$]*";
const wordsBeforeRegularExpression = [
  "case",
  "delete",
  "do",
  "else",
  "in",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
];

// The sorted, unique names used as `connections.<name>`, `connections?.<name>` or `connections["<name>"]`.
export function findConnectionNames(code: string): string[] {
  const names = new Set<string>();
  for (const access of scanConnectionAccess(code)) {
    if (access.name !== undefined) names.add(access.name);
  }
  return [...names].sort();
}

// The lines that use `connections[...]` with a computed name, or use `connections` itself as a value.
export function findDynamicConnectionAccess(code: string): number[] {
  const lines = scanConnectionAccess(code)
    .filter((access) => access.name === undefined)
    .map((access) => access.line);
  return [...new Set(lines)];
}

// The calls to `http.<method>(`, `fetch(` and `new HttpClient(`.
export function findDirectHttpCalls(code: string): Finding[] {
  const masked = maskNonCode(code);
  const pattern = new RegExp(
    `(?<![\\w$.])(?:http\\s*\\??\\.\\s*${identifier}\\s*\\(|(?:globalThis\\s*\\.\\s*)?fetch\\s*\\(|new\\s+HttpClient\\s*\\()`,
    "g",
  );
  return [...masked.matchAll(pattern)].map((match) => ({
    line: lineNumberAt(masked, match.index),
    text: match[0].replace(/\s+/g, " "),
  }));
}

function scanConnectionAccess(code: string): ConnectionAccess[] {
  const masked = maskNonCode(code);
  const accesses: ConnectionAccess[] = [];
  for (const match of masked.matchAll(/(?<![\w$.])connections(?![\w$])/g)) {
    const line = lineNumberAt(masked, match.index);
    const afterIndex = match.index + match[0].length;
    const rest = masked.slice(afterIndex);

    const property = rest.match(new RegExp(`^\\s*\\??\\.\\s*(${identifier})`));
    if (property) {
      accesses.push({ line, name: property[1] });
      continue;
    }

    const bracket = rest.match(/^\s*(?:\?\.\s*)?\[/);
    if (bracket) {
      // The masked text has no string contents, so the name is read from the original code.
      const literal = code
        .slice(afterIndex + bracket[0].length)
        .match(/^\s*(["'`])([^"'`\\$]+)\1\s*\]/);
      accesses.push({ line, name: literal?.[2] });
      continue;
    }

    accesses.push({ line, name: undefined });
  }
  return accesses;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let position = 0; position < index; position += 1) {
    if (text[position] === "\n") line += 1;
  }
  return line;
}

// Returns text of the same length and with the same line breaks, where comments and the insides
// of string, template and regular expression literals are replaced by spaces. The code inside a
// template's `${...}` is kept.
function maskNonCode(code: string): string {
  const characters = code.split("");
  const templateBraces: boolean[] = [];

  function blank(start: number, end: number): void {
    const limit = Math.min(end, code.length);
    for (let position = start; position < limit; position += 1) {
      if (characters[position] !== "\n" && characters[position] !== "\r") {
        characters[position] = " ";
      }
    }
  }

  // Blanks template text from `start` and returns where code continues.
  function skipTemplateText(start: number): number {
    let end = start;
    while (end < code.length) {
      if (code[end] === "\\") {
        end += 2;
      } else if (code[end] === "`") {
        blank(start, end);
        return end + 1;
      } else if (code[end] === "$" && code[end + 1] === "{") {
        blank(start, end);
        templateBraces.push(true);
        return end + 2;
      } else {
        end += 1;
      }
    }
    blank(start, end);
    return end;
  }

  function regularExpressionCanStartAt(position: number): boolean {
    let before = position - 1;
    while (before >= 0 && /\s/.test(characters[before])) before -= 1;
    if (before < 0) return true;
    if (/[(,=:[!&|?{};+\-*%<>~^]/.test(characters[before])) return true;
    let wordStart = before;
    while (wordStart >= 0 && /[\w$]/.test(characters[wordStart])) {
      wordStart -= 1;
    }
    const word = characters.slice(wordStart + 1, before + 1).join("");
    return wordsBeforeRegularExpression.includes(word);
  }

  let position = 0;
  while (position < code.length) {
    const character = code[position];
    const following = code[position + 1];

    if (character === "/" && following === "/") {
      const lineEnd = code.indexOf("\n", position);
      const end = lineEnd === -1 ? code.length : lineEnd;
      blank(position, end);
      position = end;
    } else if (character === "/" && following === "*") {
      const close = code.indexOf("*/", position + 2);
      const end = close === -1 ? code.length : close + 2;
      blank(position, end);
      position = end;
    } else if (character === '"' || character === "'") {
      let end = position + 1;
      while (
        end < code.length &&
        code[end] !== character &&
        code[end] !== "\n"
      ) {
        end += code[end] === "\\" ? 2 : 1;
      }
      blank(position + 1, end);
      position = end + 1;
    } else if (character === "`") {
      position = skipTemplateText(position + 1);
    } else if (character === "{") {
      templateBraces.push(false);
      position += 1;
    } else if (character === "}") {
      const closesTemplateExpression = templateBraces.pop();
      position += 1;
      if (closesTemplateExpression) position = skipTemplateText(position);
    } else if (character === "/" && regularExpressionCanStartAt(position)) {
      let end = position + 1;
      let insideClass = false;
      while (end < code.length && code[end] !== "\n") {
        if (code[end] === "\\") {
          end += 2;
          continue;
        }
        if (code[end] === "[") insideClass = true;
        else if (code[end] === "]") insideClass = false;
        else if (code[end] === "/" && !insideClass) break;
        end += 1;
      }
      if (code[end] === "/") {
        blank(position + 1, end);
        position = end + 1;
      } else {
        position += 1;
      }
    } else {
      position += 1;
    }
  }
  return characters.join("");
}
