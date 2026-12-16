// Artoria (ATL) - Copyright (c) 2026 ArtoriaLabs
// SPDX-License-Identifier: MIT

import { builtin, builtinMember, Intrinsic } from "./builtins";
import { identifier } from "./lexer";
import { Project } from "./project";
import { Binding, keywords, records, Site, Source } from "./source";

export type Target = Source | Binding | Intrinsic;

interface Type {
    name: string;
    decl?: Binding;
    args?: Type[];
}

const functions = new Set(["function", "method"]);
const unknown: Type = { name: "" };

function type(name: string, ...args: Type[]): Type {
    return { name, args };
}

function declared(decl: Binding, args?: Type[]): Type {
    return { name: decl.file.text(decl.index), decl, args };
}

function unwrap(value: Type): Type {
    return value.name === "Result" ? value.args?.[0] ?? unknown : value;
}

function element(value: Type): Type {
    if (value.name === "string") {
        return type("uint8");
    }
    return value.args?.at(-1) ?? unknown;
}

function memberAccess(file: Source, i: number): boolean {
    return file.text(i - 1) === "." || file.text(i - 1) === "?.";
}

// Keep resolution caches for one request only. They may depend on unsaved
// changes in any file along an import, inheritance or return-type chain.
export class Resolver {
    private readonly targets = new Map<Source, Map<number, Target | undefined>>();
    private readonly types = new Map<Source, Map<number, Type>>();
    private readonly macros = new Map<string, Binding[]>();
    private depth = 0;

    constructor(readonly project: Project) {
        for (const file of project.files.values()) {
            for (const [name, macro] of file.globalMacros) {
                const group = this.macros.get(name) ?? [];
                group.push(macro);
                this.macros.set(name, group);
            }
        }
    }

    resolve(file: Source, i: number): Target | undefined {
        if (this.depth > 80 || !identifier(file.text(i))) {
            return;
        }
        let cache = this.targets.get(file);
        if (!cache) {
            cache = new Map();
            this.targets.set(file, cache);
        }
        if (cache.has(i)) {
            return cache.get(i);
        }
        cache.set(i, undefined);
        this.depth++;
        const target = this.lookup(file, i);
        this.depth--;
        cache.set(i, target);
        return target;
    }

    private lookup(file: Source, i: number): Target | undefined {
        const word = file.text(i);
        const decl = file.declarations.get(i);
        if (decl) {
            return decl;
        }
        const path = file.paths.get(i);
        if (path) {
            return this.project.imported(file, path);
        }
        if (file.directives.has(i)) {
            return;
        }
        if (memberAccess(file, i)) {
            const left = this.resolve(file, i - 2);
            if (left instanceof Source) {
                return this.project.exported(left, word);
            }
            return this.member(this.receiver(file, i), word);
        }
        if (file.text(i - 1) === "@") {
            const attr = builtin("@" + word);
            if (attr) {
                return attr;
            }
        } else if (keywords.has(word)) {
            return;
        }
        if (word === "this" || word === "base") {
            const owner = file.enclosing(i, records);
            if (word === "base" && owner?.bases?.length) {
                return this.readType(file, owner.bases[0]).decl;
            }
            return owner;
        }
        if (file.text(i + 1) === ":" && ["(", "{", ","].includes(file.text(i - 1))) {
            const open = file.parent(i);
            const target = this.resolve(file, this.beforeArguments(file, open));
            if (target && !(target instanceof Intrinsic || target instanceof Source)) {
                const label = target.parameters?.find(p => p.file.text(p.index) === word) ?? target.members?.get(word);
                if (label) {
                    return label;
                }
            }
        }
        const local = file.lookup(i);
        if (local) {
            return local;
        }
        const entry = file.imported.get(i) ?? file.imports.get(word);
        if (entry) {
            const target = this.project.imported(file, entry.path);
            return target && entry.name ? this.project.exported(target, entry.name) : target;
        }
        if (file.directives.has(i - 1)) {
            return builtin("#" + word) ?? this.globalMacro(file, word);
        }
        const p = file.parent(i);
        if (file.text(p - 2) === "@" && file.text(p - 1) === "iter") {
            const owner = file.globals.get(file.text(file.unqualified(file.after(p)) + 1));
            return owner?.members?.get(word);
        }
        return builtin(word) ?? this.globalMacro(file, word);
    }

    private globalMacro(file: Source, word: string): Binding | undefined {
        for (const decl of this.macros.get(word) ?? []) {
            if (file === decl.file) {
                continue;
            }
            const reachable = new Set([decl.file]);
            for (const source of reachable) {
                for (const path of new Set(source.paths.values())) {
                    const target = this.project.imported(source, path);
                    if (target === file) {
                        return decl;
                    }
                    if (target) {
                        reachable.add(target);
                    }
                }
            }
        }
    }

    private member(owner: Type, name: string, seen = new Set<Binding>()): Target | undefined {
        const decl = owner.decl;
        if (decl && !seen.has(decl)) {
            seen.add(decl);
            const found = decl.members?.get(name);
            if (found) {
                return found;
            }
            for (const base of decl.bases ?? []) {
                const inherited = this.member(this.readType(decl.file, base), name, seen);
                if (inherited) {
                    return inherited;
                }
            }
            if (name === "new") {
                return decl;
            }
            if (decl.kind === "type") {
                return builtinMember("string", name);
            }
        }
        return owner.name ? builtinMember(decl?.kind ?? owner.name, name) : undefined;
    }

    private beforeArguments(file: Source, open: number): number {
        return file.text(open - 1) === ">" ? file.tokens[open - 1].pair - 1 : open - 1;
    }

    private receiver(file: Source, i: number): Type {
        const left = i - 2;
        if (["case", "{", "(", ",", "=>", "return", ":"].includes(file.text(left))) {
            return this.contextualType(file, i);
        }
        return this.at(file, left);
    }

    private contextualType(file: Source, i: number): Type {
        const p = file.parent(i);
        if (file.text(p) === "(") {
            return this.payload(file, p - 1, i);
        }
        if (file.text(i - 2) === "=>" || file.text(i - 2) === "return") {
            const fn = file.enclosing(i, functions);
            if (fn?.type !== undefined) {
                return unwrap(this.readType(file, fn.type));
            }
        }
        const subject = file.switches.get(p);
        if (subject !== undefined) {
            return this.expression(file, subject);
        }
        return unknown;
    }

    private payload(file: Source, variant: number, arg: number): Type {
        const target = this.resolve(file, variant);
        let receiver = this.receiver(file, variant);
        if (file.text(variant - 3) === "is") {
            receiver = this.at(file, variant - 4);
        }
        let position = 0;
        for (let j = variant + 2; j < arg; j = file.after(j)) {
            if (file.text(j) === ",") {
                position++;
            }
        }
        if (receiver.name === "Result") {
            return file.text(variant) === "Err" ? this.errorType(receiver, file) : unwrap(receiver);
        }
        if (target && !(target instanceof Intrinsic || target instanceof Source)) {
            const spec = target.payload?.[position];
            if (spec !== undefined) {
                return this.readType(target.file, spec, receiver);
            }
        }
        return unknown;
    }

    private errorType(result: Type, file: Source): Type {
        if (result.args?.[1]) {
            return result.args[1];
        }
        const common = this.project.imported(file, ["std", "errors"])?.globals.get("CommonError");
        return common ? declared(common) : unknown;
    }

    private typeArgs(file: Source, open: number, context?: Type): Type[] {
        const args: Type[] = [];
        const end = file.end(open);
        for (let i = open + 1; i < end; i++) {
            args.push(this.readType(file, i, context));
            i = file.typeEnd(i);
            if (file.text(i) !== ",") {
                break;
            }
        }
        return args;
    }

    private readType(file: Source, i: number, context?: Type): Type {
        i = file.unqualified(i);
        if (file.text(i + 1) === ".") {
            i += 2;
        }
        const target = this.resolve(file, i);
        let result = type(file.text(i));
        let j = i + 1;
        if (file.text(j) === "<" && file.tokens[j].pair > j) {
            result.args = this.typeArgs(file, j, context);
            j = file.after(j);
        }
        if (target && !(target instanceof Intrinsic || target instanceof Source)) {
            const index = context?.decl?.generics?.indexOf(target) ?? -1;
            result = context?.args?.[index] ?? declared(target, result.args);
        }
        while (file.text(j) === "[" || file.text(j) === "?") {
            if (file.text(j) === "[") {
                result = type("array", result);
            }
            j = file.after(j);
        }
        return result;
    }

    private expression(file: Source, start: number): Type {
        let i = start;
        if (file.text(i) === "(") {
            i = file.after(i) - 1;
        }
        while (i < file.tokens.length) {
            const next = file.text(i + 1);
            if (next === "." || next === "?.") {
                i += 2;
            } else if (next === "?" || next === "(" || next === "[" ||
                (next === "<" && file.tokens[i + 1].pair > i + 1)) {
                i = file.after(i + 1) - 1;
            } else {
                break;
            }
        }
        return this.at(file, i);
    }

    private at(file: Source, i: number): Type {
        if (this.depth > 80 || i < 0) {
            return unknown;
        }
        let cache = this.types.get(file);
        if (!cache) {
            cache = new Map();
            this.types.set(file, cache);
        }
        const known = cache.get(i);
        if (known) {
            return known;
        }
        cache.set(i, unknown);
        this.depth++;
        const value = this.infer(file, i);
        this.depth--;
        cache.set(i, value);
        return value;
    }

    private infer(file: Source, i: number): Type {
        const word = file.text(i);
        if (word === "?") {
            return unwrap(this.at(file, i - 1));
        }
        if (word === "]") {
            const owner = this.at(file, file.tokens[i].pair - 1);
            return file.text(i + 1) === "{" ? type("array", owner) : type("Result", element(owner));
        }
        if (word === ">" && file.tokens[i].pair >= 0) {
            const open = file.tokens[i].pair;
            return { ...this.at(file, open - 1), args: this.typeArgs(file, open) };
        }
        if (word === ")") {
            const open = file.tokens[i].pair;
            const fn = this.beforeArguments(file, open);
            if (!identifier(file.text(fn)) || keywords.has(file.text(fn)) && !memberAccess(file, fn)) {
                return this.expression(file, open + 1);
            }
            return this.namedType(file, fn, open);
        }
        if (word === "}" && file.tokens[i].pair >= 0) {
            return this.at(file, file.tokens[i].pair - 1);
        }
        if (/^["`]|^f"/.test(word)) {
            return type("string");
        }
        if (/^\d/.test(word)) {
            return type(word.includes(".") ? "float64" : "int32");
        }
        return this.namedType(file, i);
    }

    private namedType(file: Source, i: number, open?: number): Type {
        const target = this.resolve(file, i);
        const name = file.text(i);
        const owner = memberAccess(file, i) ? this.receiver(file, i) : unknown;
        if (name === "new" && owner.name) {
            return type("Result", owner);
        }
        if (target instanceof Source || !target) {
            return unknown;
        }
        if (target instanceof Intrinsic) {
            if (target.kind === "type" || target.kind === "namespace") {
                return type(name);
            }
            if (open && ["move", "checked", "unchecked"].includes(name)) {
                return this.expression(file, open + 1);
            }
            return this.intrinsicType(file, name, owner);
        }
        if (records.has(target.kind)) {
            return declared(target);
        }
        if (target.kind === "enumMember") {
            return owner.name ? owner : declared(target.owner!);
        }
        if (target.pattern !== undefined) {
            return this.payload(target.file, target.pattern, target.index);
        }
        if (target.type !== undefined) {
            let context = owner;
            if (open && target.generics) {
                const args = file.text(i + 1) === "<" ? this.typeArgs(file, i + 1) : this.inferArguments(file, open, target);
                context = declared(target, args);
            }
            return this.readType(target.file, target.type, context);
        }
        if (target.initializer !== undefined) {
            const value = this.expression(target.file, target.initializer);
            return target.element ? element(value) : value;
        }
        return unknown;
    }

    private inferArguments(file: Source, open: number, fn: Binding): Type[] {
        const args: Type[] = [];
        let j = open + 1;
        for (const param of fn.parameters ?? []) {
            if (j >= file.end(open)) {
                break;
            }
            const spec = this.readType(param.file, param.type!);
            const index = spec.decl ? fn.generics!.indexOf(spec.decl) : -1;
            if (index >= 0) {
                args[index] = this.expression(file, j);
            }
            while (j < file.end(open) && file.text(j) !== ",") {
                j = file.after(j);
            }
            j++;
        }
        return args;
    }

    private intrinsicType(file: Source, name: string, owner: Type): Type {
        switch (name) {
            case "value":
            case "return_err":
                return owner.args?.[0] ?? unknown;
            case "error":
                return this.errorType(owner, file);
            case "get":
                return element(owner);
            case "take":
            case "pop":
                return type("Result", element(owner));
            case "view":
            case "view_mut":
            case "bytes":
                return type("array", element(owner));
            case "text":
            case "trim_space":
                return type("string");
            case "take_string":
            case "read_text":
            case "arg":
                return type("Result", type("string"));
            case "len":
            case "capacity":
            case "used":
                return type("int64");
            case "try_add":
            case "try_sub":
            case "try_mul":
            case "try_div":
            case "try_mod":
            case "try_from":
            case "parse":
            case "slice":
            case "clone":
            case "adopt":
                return type("Result", owner);
            default:
                return owner;
        }
    }

    references(target: Target, includeDeclaration: boolean): Site[] {
        const result: Site[] = [];
        const names = new Set<string>();
        if (!(target instanceof Source)) {
            names.add(target instanceof Intrinsic ? target.name : target.file.text(target.index));
        }
        const local = !(target instanceof Source || target instanceof Intrinsic) && !target.owner &&
            target.start > 0 && target.kind !== "macro" && target.kind !== "parameter";
        const files = local ? [target.file] : this.project.files.values();
        for (const file of files) {
            const candidates = new Set(names);
            for (const [alias, entry] of file.imports) {
                if (!entry.name || entry.name !== alias) {
                    candidates.add(alias);
                }
            }
            if (target instanceof Source) {
                for (const index of file.paths.keys()) {
                    candidates.add(file.text(index));
                }
            }
            for (const name of candidates) {
                for (const index of file.occurrences.get(name) ?? []) {
                    if (this.resolve(file, index) !== target) {
                        continue;
                    }
                    if (includeDeclaration || !file.declarations.has(index)) {
                        result.push({ file, index, kind: "reference" });
                    }
                }
            }
        }
        return result;
    }
}
