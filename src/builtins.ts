// Artoria (ATL) - Copyright (c) 2026 ArtoriaLabs
// SPDX-License-Identifier: MIT

import { type Binding, Source } from "./source";

export function isInteger(name: string): boolean {
    return /^(?:u?int\d+|[iu]size|byte)$/.test(name);
}

export class Intrinsic {
    readonly name: string;

    constructor(readonly definition: Binding, readonly kind: string) {
        this.name = definition.file.text(definition.index);
    }
}

// Keep one identity per SDK declaration. Definition, hover and references
// all use the same snapshot, including unsaved edits to builtin.atl.
export class Builtins {
    private readonly symbols = new Map<string, Intrinsic>();
    readonly declarations = new Map<Binding, Intrinsic>();

    constructor(file?: Source) {
        if (!file) {
            return;
        }
        for (const decl of file.declarations.values()) {
            if (decl.owner) {
                this.add(file.text(decl.owner.index) + ".", decl);
            } else if (decl.kind === "macro") {
                this.add("#", decl);
            } else if (decl.start === 0) {
                const marker = file.text(decl.index - 3) === "@" ? file.text(decl.index - 2) : "";
                if (marker === "attribute") {
                    this.add("@", decl, "decorator");
                } else if (marker !== "private") {
                    const namespace = decl.members?.size && [...decl.members.values()].every(group =>
                        group.every(item => item.kind === "method" && file.text(item.index - 2) === "static"));
                    const kind = decl.members ? "type" : decl.kind;
                    this.add("", decl, namespace ? "namespace" : kind);
                }
            }
        }
    }

    private add(prefix: string, decl: Binding, kind = decl.kind): void {
        const symbol = new Intrinsic(decl, kind);
        this.symbols.set(prefix + symbol.name, symbol);
        this.declarations.set(decl, symbol);
    }

    get(name: string): Intrinsic | undefined {
        return this.symbols.get(name);
    }

    member(type: string, name: string): Intrinsic | undefined {
        let group = type;
        if (isInteger(type)) {
            group = "integer";
        } else if (/^float\d+$/.test(type)) {
            group = "float";
        } else if (["List", "string", "array"].includes(type)) {
            group = "sequence";
        }
        const direct = this.get(type + "." + name) ?? (type === "string" ? this.get("text." + name) : undefined);
        return direct ?? this.get(group + "." + name) ?? this.get("object." + name);
    }
}

const snapshots = new WeakMap<Source, Builtins>();
const empty = new Builtins();

export function builtins(file?: Source): Builtins {
    if (!file) {
        return empty;
    }
    let table = snapshots.get(file);
    if (!table) {
        table = new Builtins(file);
        snapshots.set(file, table);
    }
    return table;
}
