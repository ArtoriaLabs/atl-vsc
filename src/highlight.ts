// Artoria (ATL) - Copyright (c) 2026 ArtoriaLabs
// SPDX-License-Identifier: MIT

import * as vscode from "vscode";
import { Intrinsic } from "./builtins";
import { identifier } from "./lexer";
import { Resolver, Target } from "./resolver";
import { Source } from "./source";

const kinds = [
    "namespace", "type", "class", "enum", "interface", "struct", "typeParameter",
    "parameter", "variable", "property", "enumMember", "function", "method", "macro", "decorator",
];
export const legend = new vscode.SemanticTokensLegend(kinds, ["declaration", "readonly", "defaultLibrary"]);

function semanticKind(target: Target): string {
    if (target instanceof Source) {
        return "namespace";
    }
    switch (target.kind) {
        case "oneof":
        case "bitflags":
            return "enum";
        case "constant":
            return "variable";
        default:
            return target.kind;
    }
}

export function semanticTokens(file: Source, resolver: Resolver): vscode.SemanticTokens {
    const builder = new vscode.SemanticTokensBuilder(legend);
    let attributeEnd = -1;
    for (let i = 0; i < file.tokens.length; i++) {
        const token = file.tokens[i];
        if (token.text === "@") {
            attributeEnd = file.attributes.get(i)!;
        }
        if (!identifier(token.text) || token.text === "this" || token.text === "base") {
            continue;
        }
        const target = resolver.resolve(file, i);
        let kind: string;
        let modifiers = 0;
        if (i <= attributeEnd) {
            kind = "decorator";
        } else if (target) {
            kind = semanticKind(target);
            if (file.declarations.has(i)) {
                modifiers |= 1;
            }
            if (!(target instanceof Source) && target.kind === "constant") {
                modifiers |= 2;
            }
            if (target instanceof Intrinsic) {
                modifiers |= 4;
            }
        } else if (file.paths.has(i) || file.text(file.parent(i) - 1) === "extern") {
            kind = "namespace";
        } else if (file.directives.has(i - 1) || file.text(i - 2) === "#") {
            kind = "macro";
        } else {
            continue;
        }
        builder.push(token.line, token.column, token.text.length, kinds.indexOf(kind), modifiers);
    }
    return builder.build();
}

// A language-specific theme color keeps @ and the full qualified name
// together, even in themes without a style for semantic decorators.
export function decorate(editor: vscode.TextEditor, file: Source, style: vscode.TextEditorDecorationType): void {
    const ranges: vscode.Range[] = [];
    for (const [start, end] of file.attributes) {
        const a = file.tokens[start];
        const b = file.tokens[end];
        if (b && identifier(b.text) && a.line === b.line) {
            ranges.push(new vscode.Range(a.line, a.column, b.line, b.column + b.text.length));
        }
    }
    editor.setDecorations(style, ranges);
}
