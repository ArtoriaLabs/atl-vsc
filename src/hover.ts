// Artoria (ATL) - Copyright (c) 2026 ArtoriaLabs
// SPDX-License-Identifier: MIT

import { type Binding, Source } from "./source";

// Include qualified attributes and their balanced arguments. A comment
// above a run of annotations documents the declaration below them.
function startOf(file: Source, index: number): number {
    while (index > 0) {
        if (file.text(index - 1) === "static") {
            index--;
            continue;
        }
        const end = file.text(index - 1) === ")" ? file.tokens[index - 1].pair - 1 : index - 1;
        let start = end - 1;
        while (file.text(start) === ".") {
            start -= 2;
        }
        if (file.attributes.get(start) !== end) {
            break;
        }
        index = start;
    }
    return index;
}

function documentation(source: string, line: number): string {
    const lines: string[] = [];
    while (line > 0) {
        const start = line > 1 ? source.lastIndexOf("\n", line - 2) + 1 : 0;
        const match = /^[ \t]*\/\/ ?(.*)$/.exec(source.slice(start, line - 1).trimEnd());
        if (!match || /^(?:SPDX-License-Identifier:|Artoria \(ATL\) - Copyright)/.test(match[1])) {
            break;
        }
        lines.push(match[1]);
        line = start;
    }
    return lines.reverse().join("\n").trim();
}

export function describe(decl: Binding): { signature: string; documentation: string } {
    const { file, index } = decl;
    const first = file.tokens[startOf(file, decl.headerStart ?? index)];
    const last = file.tokens[(decl.headerEnd ?? index + 1) - 1] ?? file.tokens[index];
    const line = first.offset - first.column;
    const indent = file.source.slice(line, first.offset);
    const end = last.offset + last.text.length;
    const text = file.source.slice(first.offset, Math.min(first.offset + 2000, end));
    const lines = text.split(/\r?\n/);
    if (indent && !indent.trim()) {
        for (let i = 1; i < lines.length; i++) {
            if (lines[i].startsWith(indent)) {
                lines[i] = lines[i].slice(indent.length);
            }
        }
    }
    const signature = lines.join("\n") + (text.length < end - first.offset ? "…" : "");
    return { signature, documentation: indent.trim() ? "" : documentation(file.source, line) };
}
