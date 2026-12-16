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
        if (file.platforms.has(i)) {
            return builtin("#" + word);
        }
        if (memberAccess(file, i)) {
            const left = this.resolve(file, i - 2);
            if (left instanceof Source) {
                return this.project.exported(left, word);
            }
            return this.member(this.receiver(file, i), word);
        }
        if (file.text(i - 1) === "is" && builtin("is." + word)) {
            return builtin("is." + word);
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
        const open = file.parent(i);
        if (file.text(i + 1) === ":" && ["(", "{", ","].includes(file.text(i - 1))) {
            const target = this.resolve(file, this.beforeArguments(file, open));
            if (target && !(target instanceof Intrinsic || target instanceof Source)) {
                const label = target.parameters?.find(p => p.file.text(p.index) === word) ?? target.members?.get(word);
                if (label) {
                    return label;
                }
                if (target.file.path.endsWith("attributes.atl")) {
                    return builtin(target.file.text(target.index) + "." + word);
                }
            }
        }
        if (file.text(open - 2) === "@") {
            const attr = file.text(open - 1);
            if (attr === "operator" || attr === "synchronized") {
                return builtin(attr + "." + word);
            }
            const next = file.unqualified(file.after(open));
            if (attr === "iter") {
                return file.globals.get(file.text(next + 1))?.members?.get(word);
            }
            if (["depends", "retains", "allocator"].includes(attr)) {
                const fn = file.declarations.get(next + 1);
                const param = fn?.parameters?.find(p => p.file.text(p.index) === word);
                if (param) {
                    return param;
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
        if (file.directives.has(i - 1) && file.sameLine(i - 1, i)) {
            return builtin("#" + word) ?? this.globalMacro(file, word);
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
                if (decl.kind === "enum" || decl.kind === "bitflags") {
                    break;
                }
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
        if (["RecordView", "MutableRecordView", "FieldView", "MutableFieldView"].includes(owner.name)) {
            return builtinMember(owner.name, name);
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
        const owner = this.at(file, left);
        if (owner.decl?.kind === "typeParameter") {
            // Specialization tests narrow the parameter for this branch only.
            for (let p = file.parent(i); p >= 0; p = file.parent(p)) {
                if (file.text(p) === "{" && file.text(p - 2) === "is" && this.resolve(file, p - 3) === owner.decl) {
                    return file.text(p - 1) === "shared" ? type("Shared") : this.readType(file, p - 1);
                }
            }
        }
        return owner;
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
            if (index >= 0 && !context?.args?.[index] && target.type !== undefined && this.depth < 80) {
                this.depth++;
                result = this.readType(target.file, target.type, context);
                this.depth--;
            }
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
        if (file.text(start) === "switch") {
            for (let j = start + 1; j < file.tokens.length; j = file.after(j)) {
                if (file.switches.has(j)) {
                    for (let k = j + 1; k < file.end(j); k = file.after(k)) {
                        if (file.text(k) === "=>") {
                            return this.expression(file, k + 1);
                        }
                    }
                    break;
                }
            }
            return unknown;
        }
        if (file.text(start) === "{") {
            return type("FrozenMap");
        }
        if (file.text(start) === 'f"') {
            let last = start;
            while (file.text(last + 1) === "{" && !file.switches.has(last + 1)) {
                last = file.after(last + 1) - 1;
            }
            return file.text(last + 1) === "?" ? type("string") : type("Result", type("string"));
        }
        let i = start;
        if (file.text(i) === "(") {
            i = file.after(i) - 1;
        }
        while (i < file.tokens.length) {
            const next = file.text(i + 1);
            if (next === "." || next === "?.") {
                i += 2;
            } else if (next === "as") {
                return this.readType(file, i + 2);
            } else if (next === "{" && file.text(file.after(i + 1)) === ".") {
                i = file.after(i + 1) - 1;
            } else if (next === "?" && file.sameLine(i + 1, i + 2) && /^[\w("'\x60]/.test(file.text(i + 2))) {
                // A conditional expression has the type of its alternatives.
                i += 2;
                if (file.text(i) === "(") {
                    i = file.after(i) - 1;
                }
            } else if (next === "?" || next === "(" || next === "[" ||
                (next === "<" && file.tokens[i + 1].pair > i + 1)) {
                i = file.after(i + 1) - 1;
            } else {
                break;
            }
        }
        // A comparison or logical expression can precede the conditional
        // operator. Skip nested calls and composites while finding it.
        if (/^[=!<>|&+*/%-]$/.test(file.text(i + 1)) && file.sameLine(i, i + 1)) {
            for (let j = i + 2; file.sameLine(i, j); j = file.after(j)) {
                if ([",", ";", "}", ")"].includes(file.text(j))) {
                    break;
                }
                if (file.text(j) === "?" && identifier(file.text(j + 1))) {
                    return this.expression(file, j + 1);
                }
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
            const get = owner.decl?.members?.get("get");
            if (get?.type) {
                return this.readType(get.file, get.type, owner);
            }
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
                const value = this.expression(file, open + 1);
                return name === "checked" ? type("Result", value) : value;
            }
            if (open && owner.name === "Thread" && name === "start") {
                return type("Result", type("Thread", this.expression(file, open + 1)));
            }
            if (open && name === "fields" && file.text(i + 1) === "<") {
                const view = owner.name === "MutableRecordView" ? "MutableFieldView" : "FieldView";
                return type("array", this.metadata(file, view, this.readType(file, i + 2)));
            }
            if (open && file.text(i + 1) === "<" && ["load", "borrow", "attribute", "read_le", "get"].includes(name)) {
                const item = this.readType(file, i + 2);
                return name === "read_le" ? type("Result", item) : item;
            }
            if (open && (name === "lend" || name === "lend_mut")) {
                let arg = open + 1;
                while (arg < file.end(open) && file.text(arg) !== ",") {
                    arg = file.after(arg);
                }
                return this.expression(file, arg + 1);
            }
            return this.intrinsicType(file, name, owner);
        }
        if (records.has(target.kind)) {
            return declared(target);
        }
        if (open && target.file.path.endsWith("attributes.atl") && file.text(i + 1) === "<") {
            const marker = this.readType(file, i + 2);
            switch (target.file.text(target.index)) {
                case "functions":
                case "methods":
                case "records":
                    return type("array", type("entry", marker));
                case "view":
                    return this.metadata(file, "RecordView");
                case "view_mut":
                    return this.metadata(file, "MutableRecordView");
                case "create":
                    return type("Result", marker);
            }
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
            if (!target.iteration) {
                return value;
            }
            return this.iteration(value, target.iteration === "key");
        }
        return unknown;
    }

    private metadata(file: Source, name: string, ...args: Type[]): Type {
        const module = this.project.imported(file, ["std", "attributes"]);
        const decl = module && this.project.exported(module, name);
        return decl ? declared(decl, args) : type(name, ...args);
    }

    private iteration(value: Type, key: boolean): Type {
        const methods = value.decl?.iterators;
        if (methods && (!key || methods.length > 1)) {
            const fn = value.decl?.members?.get(methods[key ? 0 : methods.length - 1]);
            if (fn?.type) {
                return element(this.readType(fn.file, fn.type, value));
            }
        }
        if (key) {
            return value.name === "FrozenMap" ? value.args?.[0] ?? unknown : type("int64");
        }
        return /^u?int\d+$/.test(value.name) ? value : element(value);
    }

    private inferArguments(file: Source, open: number, fn: Binding): Type[] {
        const args: Type[] = [];
        let j = open + 1;
        for (const param of fn.parameters ?? []) {
            if (j >= file.end(open)) {
                break;
            }
            const spec = this.readType(param.file, param.type!);
            this.inferType(fn, spec, this.expression(file, j), args);
            while (j < file.end(open) && file.text(j) !== ",") {
                j = file.after(j);
            }
            j++;
        }
        return args;
    }

    private inferType(fn: Binding, spec: Type, value: Type, args: Type[]): void {
        const index = spec.decl ? fn.generics!.indexOf(spec.decl) : -1;
        if (index >= 0) {
            args[index] = value;
        } else if (spec.args && value.args) {
            for (let i = 0; i < Math.min(spec.args.length, value.args.length); i++) {
                this.inferType(fn, spec.args[i], value.args[i], args);
            }
        }
    }

    private intrinsicType(file: Source, name: string, owner: Type): Type {
        switch (name) {
            case "attribute":
            case "value":
            case "join":
            case "return_err":
                return owner.args?.[0] ?? unknown;
            case "record":
                return this.metadata(file, "RecordType");
            case "size":
            case "address":
            case "data":
            case "callback":
                return type("uint64");
            case "table":
            case "match_mask":
            case "high_mask":
                return type("uint32");
            case "index_byte":
            case "index_of":
                return type("int64");
            case "lines":
            case "split":
            case "fields":
                return type("array", type("string"));
            case "weak":
                return type("Weak", element(owner));
            case "read":
                return type("ReadAccess", element(owner));
            case "write":
                return owner.name === "ReprWriter" ? type("Result") : type("WriteAccess", element(owner));
            case "error":
                return this.errorType(owner, file);
            case "get":
                return element(owner);
            case "take":
            case "pop":
                return type("Result", element(owner));
            case "box":
                return type("Result", type("Error"));
            case "append":
            case "append_reserved":
            case "extend":
            case "reserve":
            case "resize":
            case "truncate":
            case "insert":
            case "set":
            case "assert":
            case "mkdir":
            case "rename":
            case "make_executable":
            case "write_text":
            case "read_into":
            case "sleep_ns":
            case "remove":
            case "write_le":
            case "append_le":
                return type("Result");
            case "list_dirs":
            case "list_files":
                return type("Result", type("List", type("string")));
            case "view":
            case "view_mut":
            case "bytes":
                return type("array", element(owner));
            case "text":
            case "trim_space":
                return type("string");
            case "take_string":
            case "sha256":
            case "blake3":
            case "absolute":
            case "program_path":
            case "env":
            case "temp_file":
            case "temp_file_in":
            case "read_text":
            case "arg":
                return type("Result", type("string"));
            case "len":
            case "arg_count":
            case "heap_requests":
            case "heap_bytes":
            case "unix_ns":
            case "monotonic_ns":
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
        if (!local && !(target instanceof Source || target instanceof Intrinsic)) {
            for (const file of this.project.files.values()) {
                for (const [name, entry] of file.imports) {
                    if (entry.exported && entry.name !== name && this.resolve(file, entry.alias) === target) {
                        names.add(name);
                    }
                }
            }
        }
        const files = local ? [target.file] : this.project.files.values();
        for (const file of files) {
            const candidates = new Set(names);
            if (target instanceof Source) {
                for (const index of file.paths.keys()) {
                    candidates.add(file.text(index));
                }
            }
            for (const [alias, entry] of file.imports) {
                if (entry.name ? names.has(entry.name) : target instanceof Source) {
                    candidates.add(alias);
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
