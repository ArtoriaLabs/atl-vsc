// Artoria (ATL) - Copyright (c) 2026 ArtoriaLabs
// SPDX-License-Identifier: MIT

import { builtins, Intrinsic, isInteger } from "./builtins";
import { identifier } from "./lexer";
import { Project } from "./project";
import { type Binding, type Constraint, type Refinement, iterationAttributes, keywords, records, type Site, Source } from "./source";

export type Target = Source | Binding | Intrinsic;

interface Type {
    name: string;
    decl?: Binding;
    args?: Type[];
    alternatives?: Type[];
    outer?: Type;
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

function memberAccess(file: Source, i: number): boolean {
    return file.text(i - 1) === "." || file.text(i - 1) === "?.";
}

// Keep resolution caches for one request only. They may depend on unsaved
// changes in any file along an import, inheritance or return-type chain.
export class Resolver {
    private readonly builtin;
    private readonly signedInteger?: Binding;
    private readonly unsignedInteger?: Binding;
    private readonly bitFlags?: Binding;
    private readonly oneOf?: Binding;
    private readonly flagMethods?: Binding;
    private readonly library = new Map<string, Binding[]>();
    private readonly sequences = new Map<string, Binding>();
    private readonly frozenMap?: Binding;
    private readonly targets = new Map<Source, Map<number, Target[]>>();
    private readonly types = new Map<Source, Map<number, Type>>();
    private readonly macros = new Map<string, Binding[]>();
    private readonly implementations = new Map<Binding, Binding[]>();
    private readonly aliases = new Map<Binding, Type>();
    private readonly readingAlias = new Set<Binding>();
    private readonly requirements = new Map<Binding | Refinement, Map<string, Target[]>>();
    private depth = 0;

    constructor(readonly project: Project, private readonly navigation = true) {
        const sdk = project.builtinSource();
        this.builtin = builtins(sdk);
        if (sdk) {
            for (const [name, entries] of sdk.imports) {
                if (entries.some(entry => entry.exported)) {
                    this.library.set(name, project.exported(sdk, name));
                } else if (name === "flags") {
                    for (const entry of entries) {
                        for (const file of project.imported(sdk, entry.path)) {
                            this.flagMethods = file.globals.get("FlagSet")?.[0];
                        }
                    }
                } else if (["Slice", "FixedArray", "FrozenMap", "SignedInteger", "UnsignedInteger", "BitFlags", "OneOf"].includes(name)) {
                    // Syntax and primitive methods use private SDK imports.
                    // Their names still require an import in user code.
                    for (const entry of entries) {
                        for (const file of project.imported(sdk, entry.path)) {
                            const decl = project.exported(file, name)[0];
                            if (!decl) {
                                continue;
                            }
                            if (name === "SignedInteger") {
                                this.signedInteger = decl;
                            } else if (name === "UnsignedInteger") {
                                this.unsignedInteger = decl;
                            } else if (name === "BitFlags") {
                                this.bitFlags = decl;
                            } else if (name === "OneOf") {
                                this.oneOf = decl;
                            } else if (name === "FrozenMap") {
                                this.frozenMap = decl;
                            } else {
                                this.sequences.set(name, decl);
                            }
                        }
                    }
                }
            }
        }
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
            return choices(this.receiver(file, i)).flatMap(owner => this.membersAt(file, i, owner));
        }
        if (file.text(i - 1) === "@") {
            const attr = this.builtin.get("@" + word);
            if (attr) {
                return attr;
            }
        } else if (keywords.has(word)) {
            return this.builtin.get(word);
        }
        if (word === "Self") {
            const contract = file.enclosing(i, records);
            if (contract && ["interface", "bitflags", "enum"].includes(contract.kind)) {
                return contract;
            }
        }
        if (word === "this" || word === "base") {
            const owner = file.enclosing(i, records);
            if (word === "base" && owner?.bases?.length) {
                const parent = this.readType(file, owner.bases[0]);
                return parent.decl;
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
                }
            }
            if (labels.length) {
                return labels;
            }
        }
        if (file.text(open - 2) === "@") {
            const attr = file.text(open - 1);
            if (attr === "each" && file.text(i - 1) === ":") {
                const owner = file.enclosing(i, records);
                const hooks = owner?.members?.get(word)?.filter(item => item.kind === "method");
                if (hooks?.length) {
                    return hooks;
                }
            }
            const option = this.builtin.get(attr + "." + word);
            if (option?.kind === "enumMember") {
                return option;
            }
            const next = file.unqualified(file.after(open));
            if (iterationAttributes.has(attr)) {
                return file.globals.get(file.text(next + 1))?.flatMap(t => t.members?.get(word) ?? []);
            }
            if (["depends", "retains", "releases", "allocator"].includes(attr)) {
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
        if (!imported) {
            for (let scope = file.enclosing(i, records); scope; scope = scope.owner) {
                const nested = scope.members?.get(word)?.filter(member => records.has(member.kind));
                if (nested?.length) {
                    return nested;
                }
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
        return this.builtin.get(word) ?? this.library.get(word) ?? this.globalMacro(file, word);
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

    // A union can expose only members available on every alternative.
    // https://github.com/microsoft/TypeScript/blob/c63de15a992d37f0d6cec03ac7631872838602cb/src/compiler/checker.ts
    // The declared bound and each method-local refinement have separate
    // lifetimes. Partial edits can also make two bounds refer to each other.
    private required(file: Source, site: Binding | Refinement, owner: Type, name: string,
                     seen = new Set<Binding>()): Target[] {
        let cache = this.requirements.get(site);
        if (!cache) {
            cache = new Map();
            this.requirements.set(site, cache);
        }
        const known = cache.get(name);
        if (known) {
            return known;
        }
        cache.set(name, []);
        const bound = "bound" in site ? site.bound : site.constraint!;
        const targets = this.promised(file, bound, name, seen, owner);
        cache.set(name, targets);
        return targets;
    }

    private promised(file: Source, bound: Constraint, name: string, seen: Set<Binding>, context: Type): Target[] {
        if (typeof bound === "number") {
            return choices(this.readType(file, bound, context)).flatMap(owner => this.members(owner, name, seen));
        }
        const targets = new Set<Target>();
        for (const part of bound.parts) {
            const members = this.promised(file, part, name, new Set(seen), context);
            if (bound.operator === "|" && !members.length) {
                return [];
            }
            for (const member of members) {
                targets.add(member);
            }
        }
        return [...targets];
    }

    private membersAt(file: Source, i: number, owner: Type): Target[] {
        const name = file.text(i);
        const targets = this.members(owner, name);
        const decl = owner.decl;
        if (decl?.file !== file || !decl.refinements) {
            return targets;
        }
        const local = decl.refinements.flatMap(test => test.start <= i && i < test.end
            ? this.required(file, test, owner, name) : []);
        return targets.concat(local);
    }

    private members(owner: Type, name: string, seen = new Set<Binding>()): Target[] {
        const sdk = this.library.get(owner.name);
        const decl = owner.decl ?? sdk?.[0];
        // Integer arithmetic is declared once on the SDK's structural
        // contract. A concrete receiver keeps its own type for Self.
        if (isInteger(owner.name)) {
            const bound = owner.name.startsWith("i") ? this.signedInteger : this.unsignedInteger;
            if (bound?.constraint !== undefined) {
                const methods = this.required(bound.file, bound, owner, name, seen);
                if (methods.length) {
                    return methods;
                }
            }
        }
        if (decl && this.builtin.declarations.has(decl)) {
            const builtin = this.builtin.member(owner.name, name);
            return builtin ? [builtin] : [];
        }
        if (decl) {
            if (seen.has(decl)) {
                return [];
            }
            seen.add(decl);
            if (decl.constraint !== undefined) {
                return this.required(decl.file, decl, owner, name, seen);
            }
            if (name === "len" && decl.lengthOperator) {
                return [decl.lengthOperator];
            }
            const found = decl.members?.get(name);
            if (found) {
                if (this.navigation && decl.kind === "interface") {
                    return [...found, ...this.implementers(decl).flatMap(t => t.members?.get(name) ?? [])];
                }
                return found;
            }
            if (decl.kind === "bitflags" || decl === this.bitFlags || decl.kind === "oneof") {
                const source = decl.kind === "oneof" ? this.oneOf : this.flagMethods;
                const shared = source?.members?.get(name)?.filter(item => item.kind === "method");
                if (shared?.length) {
                    return shared;
                }
            }
            if (decl.bases && decl.kind !== "enum" && decl.kind !== "bitflags") {
                const inherited = decl.bases.flatMap(base => choices(this.readType(decl.file, base, owner))
                    .flatMap(parent => this.members(parent, name, seen)));
                if (inherited.length) {
                    return inherited;
                }
            }
            if (name === "new") {
                return [decl];
            }
        }
        let group = decl && !sdk?.includes(decl) ? decl.kind : owner.name;
        if (decl && (this.sequences.get(owner.name) === decl || (name === "len" && decl.view))) {
            group = "sequence";
        } else if (decl?.representation !== undefined && decl.file.text(decl.representation) === "string") {
            group = "string";
        }
        const extension = decl && this.project.inStdlib(decl.file) && this.builtin.get(owner.name + "." + name);
        const intrinsic = extension || (owner.name && this.builtin.member(group, name));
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
        const receiver = this.at(file, left);
        const owner = file.text(i - 1) === "?." ? unwrap(receiver) : receiver;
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
                    const test = this.readType(file, p - 1);
                    if (test.decl?.kind !== "interface" || test.decl.members?.size) {
                        return test;
                    }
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
        const types: Type[] = [];
        for (const target of this.resolveAll(file, variant)) {
            if (target instanceof Source) {
                continue;
            }
            const decl = target instanceof Intrinsic ? target.definition : target;
            const spec = decl.payload?.[position];
            if (spec !== undefined) {
                const context = target instanceof Intrinsic && decl.owner ?
                    this.receiverContext(decl.owner, receiver) : receiver;
                types.push(this.readType(decl.file, spec, context));
            }
        }
        return combine(types);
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

    // Keep the name itself navigable. Resolve members and element types
    // against the underlying declaration, including aliases in the SDK.
    private alias(decl: Binding, owner?: Type): Type {
        // A member alias such as Channel<T>.Word depends on its receiver.
        // Only file-level aliases have one result for the entire snapshot.
        const known = this.aliases.get(decl);
        if (known || this.readingAlias.has(decl)) {
            return known ?? unknown;
        }
        this.readingAlias.add(decl);
        const result = this.readType(decl.file, decl.alias!, decl.owner ? owner : undefined);
        this.readingAlias.delete(decl);
        if (!decl.owner) {
            this.aliases.set(decl, result);
        }
        return result;
    }

    private declaredType(target: Target, args: Type[] | undefined, context?: Type): Type {
        if (target instanceof Source) {
            return unknown;
        }
        const decl = target instanceof Intrinsic ? target.definition : target;
        if (decl.alias !== undefined) {
            return this.alias(decl, context);
        }
        if (decl.kind === "typeParameter") {
            for (let scope = context; scope; scope = scope.outer) {
                const index = scope.decl?.generics?.indexOf(decl) ?? -1;
                if (index >= 0) {
                    const arg = scope.args?.[index];
                    if (!arg && decl.type !== undefined) {
                        return this.readType(decl.file, decl.type, scope);
                    }
                    return arg ?? declared(decl);
                }
            }
        }
        return declared(decl, args);
    }

    private readType(file: Source, i: number, context?: Type): Type {
        if (this.depth > 80) {
            return unknown;
        }
        this.depth++;
        const result = this.readInContext(file, i, context);
        this.depth--;
        return result;
    }

    private readInContext(file: Source, i: number, context?: Type): Type {
        if (context?.alternatives) {
            return combine(context.alternatives.map(t => this.readType(file, i, t)));
        }
        i = file.unqualified(i);
        let targets = this.resolveAll(file, i);
        if (file.text(i + 1) === "." && targets.some(t => t instanceof Source)) {
            i += 2;
            targets = this.resolveAll(file, i);
        }
        let j = i + 1;
        let result: Type | undefined;
        for (;;) {
            let args: Type[] | undefined;
            if (file.text(j) === "<" && file.tokens[j].pair > j) {
                args = this.typeArgs(file, j, context);
                j = file.after(j);
            }
            if (result) {
                // Resolve each selection in the already substituted prefix.
                result = combine(choices(result).flatMap(owner => this.membersAt(file, i, owner)
                    .map(target => this.declaredType(target, args, owner))));
            } else if (file.text(i) === "Self" && context) {
                result = context.decl?.kind === "method" && context.outer ? context.outer : context;
            } else if (targets.length) {
                result = combine(targets.map(target => this.declaredType(target, args, context)));
            } else {
                result = type(file.text(i), ...(args ?? []));
            }
            if (file.text(j) !== "." || !identifier(file.text(j + 1))) {
                break;
            }
            i = j + 1;
            j += 2;
        }
        while (file.text(j) === "[" || file.text(j) === "?") {
            if (file.text(j) === "[") {
                result = this.sequence(result, file.text(j + 1) !== "]");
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
        if (file.text(start) === "{" && this.frozenMap) {
            // As in the compiler, only the first pair determines the
            // arguments. Skip nested calls and incomplete editor input.
            const end = file.end(start);
            for (let j = start + 1; j < end && file.text(j) !== ","; j = file.after(j)) {
                if (file.text(j) === ":" && j + 1 < end) {
                    const key = this.expression(file, start + 1);
                    const value = this.expression(file, j + 1);
                    return declared(this.frozenMap, [key, value]);
                }
            }
            return declared(this.frozenMap);
        }
        if (file.text(start) === "-" && /^\d/.test(file.text(start + 1))) {
            return this.at(file, start + 1);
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

    private sequence(item: Type, fixed: boolean): Type {
        const decl = this.sequences.get(fixed ? "FixedArray" : "Slice");
        return decl ? declared(decl, [item]) : type("array", item);
    }

    private element(value: Type): Type {
        if (value.alternatives) {
            return combine(value.alternatives.map(t => this.element(t)));
        }
        if (value.name === "string") {
            return type("uint8");
        }
        if (value.decl && value.decl === this.sequences.get("FixedArray")) {
            return value.args?.[0] ?? unknown;
        }
        return value.args?.at(-1) ?? unknown;
    }

    private indexed(owner: Type, access: "index" | "slice" | "window"): Type {
        const indexer = owner.decl?.indexer;
        if (access === "index" && indexer?.type !== undefined) {
            return this.readType(indexer.file, indexer.type, owner);
        }
        const view = owner.decl?.view;
        if (view?.type !== undefined) {
            owner = this.readType(view.file, view.type, owner);
        }
        const item = this.element(owner);
        if (access !== "index") {
            return this.sequence(item, access === "window");
        }
        return item;
    }

    private infer(file: Source, i: number): Type {
        const word = file.text(i);
        if (word === "?") {
            return unwrap(this.at(file, i - 1));
        }
        if (word === "]") {
            const open = file.tokens[i].pair;
            const owner = this.at(file, open - 1);
            if (file.text(i + 1) === "{" && !file.switches.has(i + 1)) {
                return this.sequence(owner, true);
            }
            let j = open + 1;
            while (j < i && file.text(j) !== "..") {
                j = file.after(j);
            }
            const access = j === i ? "index" : file.text(j + 1) === "+" ? "window" : "slice";
            return combine(choices(owner).map(t => this.indexed(t, access)));
        }
        if (word === ">" && file.tokens[i].pair >= 0) {
            const open = file.tokens[i].pair;
            const args = this.typeArgs(file, open);
            return combine(choices(this.at(file, open - 1)).map(t => ({ ...t, args })));
        }
        if (word === ")") {
            const open = file.tokens[i].pair;
            const fn = this.beforeArguments(file, open);
            if (!file.sameLine(open - 1, open) || !identifier(file.text(fn)) ||
                keywords.has(file.text(fn)) && !memberAccess(file, fn)) {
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
        const decl = target instanceof Intrinsic ? target.definition : target;
        if (decl.alias !== undefined) {
            return this.alias(decl, owner);
        }
        if (decl.kind === "typeParameter") {
            return declared(decl);
        }
        if (name === "base") {
            const parent = file.enclosing(i, records)?.bases?.[0];
            if (parent !== undefined) {
                return this.readType(file, parent);
            }
        }
        if (target instanceof Intrinsic && target.kind === "namespace") {
            return type(name);
        }
        if (records.has(decl.kind)) {
            return declared(decl);
        }
        if (decl.kind === "enumMember") {
            return owner.name ? owner : declared(decl.owner!);
        }
        if (decl.pattern !== undefined) {
            return this.payload(decl.file, decl.pattern, decl.index);
        }
        if (decl.type !== undefined) {
            let context = owner;
            if (decl.owner) {
                const group = decl.owner;
                const receivers = choices(owner);
                if (target instanceof Intrinsic) {
                    context = combine(receivers.map(t => this.receiverContext(group, t)));
                } else if (group.generics) {
                    const matches = receivers.flatMap(t => this.baseContexts(t, group, new Set()));
                    if (matches.length) {
                        context = combine(matches);
                    }
                }
            }
            if (open && decl.generics) {
                const args = file.text(i + 1) === "<" ? this.typeArgs(file, i + 1) : [];
                if (args.length < decl.generics.length) {
                    this.inferArguments(file, open, decl, args);
                }
                context = { ...declared(decl, args), outer: context };
            }
            const result = this.readType(decl.file, decl.type, context);
            // An uncalled function argument (such as a worker) carries
            // its declared output as the callable's type argument.
            return !open && functions.has(decl.kind) ? type("func", result) : result;
        }
        if (decl.initializer !== undefined) {
            const value = this.expression(decl.file, decl.initializer);
            if (!decl.iteration) {
                return value;
            }
            return this.iteration(value, decl.iteration === "key");
        }
        return unknown;
    }

    private baseContexts(receiver: Type, owner: Binding, seen: Set<Binding>): Type[] {
        const decl = receiver.decl;
        if (decl === owner) {
            return [receiver];
        }
        if (!decl?.bases || seen.has(decl)) {
            return [];
        }
        seen.add(decl);
        return decl.bases.flatMap(base => choices(this.readType(decl.file, base, receiver))
            .flatMap(t => this.baseContexts(t, owner, seen)));
    }

    // Private SDK groups share a declaration across several concrete
    // receivers. Only the type arguments vary. Calls, fields and result
    // types are all read from the same declarations used for hover.
    private receiverContext(group: Binding, receiver: Type): Type {
        switch (group.file.text(group.index)) {
            case "sequence":
                return declared(group, [this.element(receiver)]);
            default:
                return declared(group, receiver.args);
        }
    }

    private iteration(value: Type, key: boolean): Type {
        const factory = value.decl?.cursor;
        if (!key && factory) {
            const method = value.decl?.members?.get(factory)?.[0];
            if (method?.type !== undefined) {
                value = this.readType(method.file, method.type, value);
            }
        }
        const methods = value.decl?.iterators;
        if (methods && (!key || methods.length > 1)) {
            const views = value.decl?.members?.get(methods[key ? 0 : methods.length - 1]);
            if (views?.length) {
                return combine(views.map(fn => fn.type ? this.element(this.readType(fn.file, fn.type, value)) : unknown));
            }
        }
        if (key) {
            return type("usize");
        }
        const next = value.decl?.members?.get("next")?.[0];
        if (next?.type !== undefined) {
            const step = this.readType(next.file, next.type, value);
            if (step.name === "Step") {
                return this.element(step);
            }
        }
        return isInteger(value.name) ? value : this.element(value);
    }

    // An explicit prefix fixes only those positions. A method's own
    // arguments and its receiver's arguments occupy separate scopes.
    private inferArguments(file: Source, open: number, fn: Binding, args: Type[]): void {
        const fixed = args.length;
        let j = open + 1;
        for (const param of fn.parameters ?? []) {
            if (j >= file.end(open)) {
                break;
            }
            const spec = this.readType(param.file, param.type!);
            this.inferType(fn, spec, this.expression(file, j), args, fixed);
            while (j < file.end(open) && file.text(j) !== ",") {
                j = file.after(j);
            }
            j++;
        }
    }

    private inferType(fn: Binding, spec: Type, value: Type, args: Type[], fixed: number): void {
        const index = spec.decl ? fn.generics!.indexOf(spec.decl) : -1;
        if (index >= fixed) {
            args[index] = value;
        } else if (spec.args && value.args) {
            for (let i = 0; i < Math.min(spec.args.length, value.args.length); i++) {
                this.inferType(fn, spec.args[i], value.args[i], args, fixed);
            }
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
