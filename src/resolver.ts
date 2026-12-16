// Artoria (ATL) - Copyright (c) 2026 ArtoriaLabs
// SPDX-License-Identifier: MIT

import { builtins, Intrinsic } from "./builtins";
import { identifier } from "./lexer";
import { Project } from "./project";
import { Binding, keywords, records, Site, Source } from "./source";

export type Target = Source | Binding | Intrinsic;

interface Type {
    name: string;
    decl?: Binding;
    args?: Type[];
    alternatives?: Type[];
}

const functions = new Set(["function", "method"]);
const unknown: Type = { name: "" };

function type(name: string, ...args: Type[]): Type {
    return { name, args };
}

function declared(decl: Binding, args?: Type[]): Type {
    return { name: decl.file.text(decl.index), decl, args };
}

function choices(value: Type): Type[] {
    return value.alternatives ?? [value];
}

function combine(values: Type[]): Type {
    if (values.length <= 1) {
        return values[0] ?? unknown;
    }
    const alternatives = [...new Set(values.flatMap(choices))].filter(t => t !== unknown);
    if (alternatives.length < 2) {
        return alternatives[0] ?? unknown;
    }
    return { ...alternatives[0], alternatives };
}

function unwrap(value: Type): Type {
    if (value.alternatives) {
        return combine(value.alternatives.map(unwrap));
    }
    return value.name === "Result" ? value.args?.[0] ?? unknown : value;
}

function element(value: Type): Type {
    if (value.alternatives) {
        return combine(value.alternatives.map(element));
    }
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
    private readonly builtin;
    private readonly targets = new Map<Source, Map<number, Target[]>>();
    private readonly types = new Map<Source, Map<number, Type>>();
    private readonly macros = new Map<string, Binding[]>();
    private readonly instances = new Map<Binding, Type[]>();
    private readonly implementations = new Map<Binding, Binding[]>();
    private depth = 0;

    constructor(readonly project: Project, private readonly navigation = true) {
        this.builtin = builtins(project.builtinSource());
        for (const file of project.files.values()) {
            for (const [name, macros] of file.globalMacros) {
                const group = this.macros.get(name) ?? [];
                group.push(...macros);
                this.macros.set(name, group);
            }
        }
    }

    resolve(file: Source, i: number): Target | undefined {
        return this.resolveAll(file, i)[0];
    }

    resolveAll(file: Source, i: number): Target[] {
        if (this.depth > 80 || !identifier(file.text(i))) {
            return [];
        }
        let cache = this.targets.get(file);
        if (!cache) {
            cache = new Map();
            this.targets.set(file, cache);
        }
        const cached = cache.get(i);
        if (cached) {
            return cached;
        }
        cache.set(i, []);
        this.depth++;
        const found = this.lookup(file, i);
        this.depth--;
        const targets = Array.isArray(found) ? found : found ? [found] : [];
        const unique = targets.length > 1 ? [...new Set(targets)] : targets;
        cache.set(i, unique);
        return unique;
    }

    private lookup(file: Source, i: number): Target | Target[] | undefined {
        const word = file.text(i);
        const decl = file.declarations.get(i);
        if (decl) {
            return this.builtin.declarations.get(decl) ?? decl;
        }
        const path = file.paths.get(i);
        if (path) {
            return this.project.imported(file, path);
        }
        if (file.directives.has(i)) {
            return;
        }
        if (file.platforms.has(i)) {
            return this.builtin.get("#" + word);
        }
        if (memberAccess(file, i)) {
            const modules = this.resolveAll(file, i - 2).filter(t => t instanceof Source);
            if (modules.length) {
                return modules.flatMap(module => this.project.exported(module, word));
            }
            return choices(this.receiver(file, i)).flatMap(owner => this.members(owner, word));
        }
        if (file.text(i - 1) === "is" && this.builtin.get("is." + word)) {
            return this.builtin.get("is." + word);
        }
        if (file.text(i - 1) === "@") {
            const attr = this.builtin.get("@" + word);
            if (attr) {
                return attr;
            }
        } else if (keywords.has(word)) {
            return this.builtin.get(word);
        }
        if (word === "this" || word === "base") {
            const owner = file.enclosing(i, records);
            if (word === "base" && owner?.bases?.length) {
                return this.resolveAll(file, owner.bases[0]);
            }
            return owner;
        }
        const open = file.parent(i);
        if (file.text(i + 1) === ":" && ["(", "{", ","].includes(file.text(i - 1))) {
            const labels: Target[] = [];
            for (const target of this.resolveAll(file, this.beforeArguments(file, open))) {
                if (target instanceof Source) {
                    continue;
                }
                const declaration = target instanceof Intrinsic ? target.definition : target;
                const param = declaration.parameters?.find(p => p.file.text(p.index) === word);
                if (param) {
                    labels.push(param);
                } else if (declaration.members?.has(word)) {
                    labels.push(...declaration.members.get(word)!);
                } else if (this.project.imported(file, ["std", "attributes"]).includes(declaration.file)) {
                    const property = this.builtin.get(declaration.file.text(declaration.index) + "." + word);
                    if (property) {
                        labels.push(property);
                    }
                }
            }
            if (labels.length) {
                return labels;
            }
        }
        if (file.text(open - 2) === "@") {
            const attr = file.text(open - 1);
            if (attr === "operator" || attr === "synchronized") {
                return this.builtin.get(attr + "." + word);
            }
            const next = file.unqualified(file.after(open));
            if (attr === "iter") {
                return file.globals.get(file.text(next + 1))?.flatMap(t => t.members?.get(word) ?? []);
            }
            if (["depends", "retains", "allocator"].includes(attr)) {
                const fn = file.declarations.get(next + 1);
                const param = fn?.parameters?.find(p => p.file.text(p.index) === word);
                if (param) {
                    return param;
                }
            }
        }
        const imported = file.imported.get(i);
        if (!imported) {
            const locals = file.locals(i);
            if (locals.length) {
                return locals;
            }
        }
        const globals = imported ? undefined : file.globals.get(word);
        const entries = imported ? [imported] : file.imports.get(word);
        if (globals || entries) {
            const targets: Target[] = [...globals ?? []];
            for (const entry of entries ?? []) {
                for (const source of this.project.imported(file, entry.path)) {
                    if (entry.name) {
                        targets.push(...this.project.exported(source, entry.name));
                    } else {
                        targets.push(source);
                    }
                }
            }
            return targets;
        }
        if (file.directives.has(i - 1) && file.sameLine(i - 1, i)) {
            return this.builtin.get("#" + word) ?? this.globalMacro(file, word);
        }
        return this.builtin.get(word) ?? this.globalMacro(file, word);
    }

    private globalMacro(file: Source, word: string): Binding[] {
        const matches: Binding[] = [];
        for (const decl of this.macros.get(word) ?? []) {
            if (file === decl.file) {
                continue;
            }
            const reachable = new Set([decl.file]);
            for (const source of reachable) {
                for (const path of new Set(source.paths.values())) {
                    for (const target of this.project.imported(source, path)) {
                        reachable.add(target);
                    }
                }
                if (reachable.has(file)) {
                    matches.push(decl);
                    break;
                }
            }
        }
        return matches;
    }

    private members(owner: Type, name: string, seen = new Set<Binding>()): Target[] {
        const decl = owner.decl;
        if (decl) {
            if (seen.has(decl)) {
                return [];
            }
            seen.add(decl);
            const found = decl.members?.get(name);
            if (found) {
                if (this.navigation && decl.kind === "interface") {
                    return [...found, ...this.implementers(decl).flatMap(t => t.members?.get(name) ?? [])];
                }
                return found;
            }
            if (decl.bases && decl.kind !== "enum" && decl.kind !== "bitflags") {
                const inherited = decl.bases.flatMap(base => choices(this.readType(decl.file, base))
                    .flatMap(parent => this.members(parent, name, seen)));
                if (inherited.length) {
                    return inherited;
                }
            }
            if (name === "new") {
                return [decl];
            }
        }
        let group = decl?.kind ?? owner.name;
        if (decl?.kind === "type") {
            group = "string";
        } else if (["RecordView", "MutableRecordView", "FieldView", "MutableFieldView"].includes(owner.name)) {
            group = owner.name;
        }
        const intrinsic = owner.name && this.builtin.member(group, name);
        return intrinsic ? [intrinsic] : [];
    }

    private implementers(contract: Binding): Binding[] {
        const cached = this.implementations.get(contract);
        if (cached) {
            return cached;
        }
        const records: Binding[] = [];
        this.implementations.set(contract, records);
        for (const file of this.project.files.values()) {
            for (const decl of file.bodies.values()) {
                if (decl.kind !== "class" && decl.kind !== "struct") {
                    continue;
                }
                if (decl.bases?.some(base => choices(this.readType(file, base)).some(t => t.decl === contract))) {
                    records.push(decl);
                }
            }
        }
        return records;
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
        if (owner.alternatives) {
            return combine(owner.alternatives.map(value => this.specialize(file, i, value)));
        }
        return this.specialize(file, i, owner);
    }

    private specialize(file: Source, i: number, owner: Type): Type {
        if (owner.decl?.kind === "typeParameter") {
            // Specialization tests narrow the parameter for this branch only.
            for (let p = file.parent(i); p >= 0; p = file.parent(p)) {
                if (file.text(p) === "{" && file.text(p - 2) === "is" && this.resolveAll(file, p - 3).includes(owner.decl)) {
                    const test = file.text(p - 1);
                    if (test === "shared") {
                        return type("Shared");
                    }
                    if (test !== "owned" && test !== "plain") {
                        return this.readType(file, p - 1);
                    }
                }
            }
            const candidates = this.specializations(owner.decl);
            if (candidates.length) {
                return combine(candidates);
            }
        }
        return owner;
    }

    // Follow actual uses of the generic declaration, including forwarding
    // through another generic. Cache before descending to break cycles.
    private specializations(param: Binding): Type[] {
        const known = this.instances.get(param);
        if (known) {
            return known;
        }
        this.instances.set(param, []);
        const generic = param.genericOwner;
        if (!generic?.generics) {
            return [];
        }
        const results = new Set<Type>();
        const position = generic.generics.indexOf(param);
        const add = (arg: Type) => {
            for (const value of choices(arg)) {
                if (value.decl?.kind === "typeParameter") {
                    for (const concrete of this.specializations(value.decl)) {
                        results.add(concrete);
                    }
                } else if (value.name) {
                    results.add(value);
                }
            }
        };
        if (param.type !== undefined) {
            add(this.readType(param.file, param.type));
        }
        if (this.navigation) {
            for (const { file, index } of this.references([generic], false)) {
                const open = index + 1;
                if (file.text(open) === "<" && file.tokens[open].pair > open) {
                    const arg = this.typeArgs(file, open)[position];
                    if (arg) {
                        add(arg);
                    }
                } else if (file.text(open) === "(" && generic.parameters) {
                    const arg = this.inferArguments(file, open, generic)[position];
                    if (arg) {
                        add(arg);
                    }
                }
            }
        }
        const instances = [...results];
        this.instances.set(param, instances);
        return instances;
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
        const types: Type[] = [];
        for (const target of this.resolveAll(file, variant)) {
            if (target instanceof Intrinsic || target instanceof Source) {
                continue;
            }
            const spec = target.payload?.[position];
            if (spec !== undefined) {
                types.push(this.readType(target.file, spec, receiver));
            }
        }
        return combine(types);
    }

    private errorType(result: Type, file: Source): Type {
        if (result.alternatives) {
            return combine(result.alternatives.map(t => this.errorType(t, file)));
        }
        if (result.args?.[1]) {
            return result.args[1];
        }
        const common = this.project.imported(file, ["std", "errors"]).flatMap(f => f.globals.get("CommonError") ?? []);
        return combine(common.map(t => declared(t)));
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
        if (context?.alternatives) {
            return combine(context.alternatives.map(t => this.readType(file, i, t)));
        }
        i = file.unqualified(i);
        if (file.text(i + 1) === ".") {
            i += 2;
        }
        const targets = this.resolveAll(file, i);
        let result = type(file.text(i));
        let j = i + 1;
        if (file.text(j) === "<" && file.tokens[j].pair > j) {
            result.args = this.typeArgs(file, j, context);
            j = file.after(j);
        }
        if (targets.length) {
            result = combine(targets.map(target => {
                if (target instanceof Intrinsic || target instanceof Source) {
                    return result;
                }
                const index = context?.decl?.generics?.indexOf(target) ?? -1;
                return context?.args?.[index] ?? declared(target, result.args);
            }));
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
            const getters = owner.decl?.members?.get("get");
            if (getters?.length) {
                return combine(getters.map(get => get.type ? this.readType(get.file, get.type, owner) : unknown));
            }
            return file.text(i + 1) === "{" ? type("array", owner) : type("Result", element(owner));
        }
        if (word === ">" && file.tokens[i].pair >= 0) {
            const open = file.tokens[i].pair;
            const args = this.typeArgs(file, open);
            return combine(choices(this.at(file, open - 1)).map(t => ({ ...t, args })));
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
        const targets = this.resolveAll(file, i);
        return combine(targets.map(target => this.targetType(file, i, target, open)));
    }

    private targetType(file: Source, i: number, target: Target, open?: number): Type {
        const name = file.text(i);
        const owner = memberAccess(file, i) ? this.receiver(file, i) : unknown;
        if (name === "new" && owner.name) {
            return type("Result", owner);
        }
        if (target instanceof Source) {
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
            if (open && name === "fields" && (owner.name === "MutableRecordView" || owner.name === "RecordView")) {
                const view = owner.name === "MutableRecordView" ? "MutableFieldView" : "FieldView";
                return type("array", this.metadata(file, view, owner.args?.[0] ?? unknown));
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
            return combine(choices(owner).map(t => this.intrinsicType(file, name, t)));
        }
        if (records.has(target.kind)) {
            return declared(target);
        }
        if (open && this.project.imported(file, ["std", "attributes"]).includes(target.file) && file.text(i + 1) === "<") {
            const marker = this.readType(file, i + 2);
            switch (target.file.text(target.index)) {
                case "functions":
                case "methods":
                case "records":
                    return type("array", type("entry", marker));
                case "view":
                    return this.metadata(file, "RecordView", marker);
                case "view_mut":
                    return this.metadata(file, "MutableRecordView", marker);
                case "project":
                    return type("Result", this.metadata(file, "RecordView", marker));
                case "project_mut":
                    return type("Result", this.metadata(file, "MutableRecordView", marker));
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
            if (owner.alternatives && target.owner) {
                const matches = owner.alternatives.filter(t => t.decl === target.owner);
                if (matches.length) {
                    context = combine(matches);
                }
            }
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
        const decls = this.project.imported(file, ["std", "attributes"]).flatMap(m => this.project.exported(m, name));
        return decls.length ? combine(decls.map(t => declared(t, args))) : type(name, ...args);
    }

    private iteration(value: Type, key: boolean): Type {
        const methods = value.decl?.iterators;
        if (methods && (!key || methods.length > 1)) {
            const views = value.decl?.members?.get(methods[key ? 0 : methods.length - 1]);
            if (views?.length) {
                return combine(views.map(fn => fn.type ? element(this.readType(fn.file, fn.type, value)) : unknown));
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

    references(targets: Target[], includeDeclaration: boolean): Site[] {
        const result: Site[] = [];
        const names = new Set<string>();
        const modules = targets.some(t => t instanceof Source);
        const matches = (file: Source, i: number) => this.resolveAll(file, i).some(t => targets.includes(t));
        for (const target of targets) {
            if (!(target instanceof Source)) {
                names.add(target instanceof Intrinsic ? target.name : target.file.text(target.index));
            }
        }
        const target = targets[0];
        const local = targets.length === 1 && !(target instanceof Source || target instanceof Intrinsic) && !target.owner &&
            target.start > 0 && target.kind !== "macro" && target.kind !== "parameter";
        if (!local && !modules) {
            for (const file of this.project.files.values()) {
                for (const [name, entries] of file.imports) {
                    if (entries.some(entry => entry.exported && entry.name !== name && matches(file, entry.alias))) {
                        names.add(name);
                    }
                }
            }
        }
        const files = local ? [target.file] : this.project.files.values();
        for (const file of files) {
            const candidates = new Set(names);
            if (modules) {
                for (const index of file.paths.keys()) {
                    candidates.add(file.text(index));
                }
            }
            for (const [alias, entries] of file.imports) {
                if (entries.some(entry => entry.name ? names.has(entry.name) : modules)) {
                    candidates.add(alias);
                }
            }
            for (const name of candidates) {
                for (const index of file.occurrences.get(name) ?? []) {
                    if (!matches(file, index)) {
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
