// Artoria (ATL) - Copyright (c) 2026 ArtoriaLabs
// SPDX-License-Identifier: MIT

export interface Token {
    text: string;
    offset: number;
    line: number;
    column: number;
    parent: number;
    pair: number;
}

export function identifier(text: string): boolean {
    return /^[A-Za-z_]/.test(text);
}

const closing = new Map([["(", ")"], ["[", "]"], ["{", "}"], ["<", ">"]]);

// Keep offsets in UTF-16 so VS Code positions survive non-ASCII text in literals.
export function scan(source: string): Token[] {
    const tokens: Token[] = [];
    const stack: number[] = [];
    const lexeme = /[ \t\r\n\uFEFF]+|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|`[^`]*(?:`|$)|f"|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|[A-Za-z_]\w*|0[xXbBoO]\w*|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?[\d_]+)?|:=|=>|\?\?=?|\?\.|\.\.|./y;
    const fragment = /(?:\\.|\{\{|\}\}|[^"\\{\n])*/y;
    const interpolation = new Set<number>();
    let offset = 0;
    let line = 0;
    let start = 0;
    let formatted = false;

    while (offset < source.length) {
        if (formatted) {
            fragment.lastIndex = offset;
            fragment.exec(source);
            offset = fragment.lastIndex;
            formatted = false;
            if (source[offset] === "{") {
                interpolation.add(tokens.length);
            }
            if (source[offset] !== "{") {
                if (source[offset] === '"') {
                    offset++;
                }
                continue;
            }
        }
        lexeme.lastIndex = offset;
        const text = lexeme.exec(source)?.[0] ?? source[offset];
        const at = offset;
        const row = line;
        const column = at - start;
        offset += text.length;
        if (text.length > 1 || text === "\n") {
            for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) {
                line++;
                start = at + i + 1;
            }
        }
        if (/^\s|^\/[/\*]/.test(text)) {
            continue;
        }
        const parent = stack.at(-1) ?? -1;
        const index = tokens.length;
        const token = { text, offset: at, line: row, column, parent, pair: -1 };
        tokens.push(token);

        if (text === 'f"') {
            formatted = true;
        } else if (closing.has(text)) {
            if (text !== "<" || (index && tokens[index - 1].offset + tokens[index - 1].text.length === at &&
                identifier(tokens[index - 1].text) && hasTypeArguments(source, offset))) {
                stack.push(index);
            }
        } else if (parent >= 0 && closing.get(tokens[parent].text) === text) {
            stack.pop();
            token.pair = parent;
            tokens[parent].pair = index;
            token.parent = tokens[parent].parent;
            if (text === "}" && interpolation.has(parent)) {
                formatted = true;
            }
        }
    }
    return tokens;
}

// Comparisons must not change the enclosing scope of the following statements.
function hasTypeArguments(source: string, offset: number): boolean {
    let depth = 1;
    for (let i = offset; i < source.length; i++) {
        const ch = source[i];
        if (ch === "<") {
            depth++;
        } else if (ch === ">") {
            if (--depth === 0) {
                return true;
            }
        } else if (!/[\w\s.,@[\]?()=]/.test(ch)) {
            break;
        }
    }
    return false;
}
