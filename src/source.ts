// Artoria (ATL) - Copyright (c) 2026 ArtoriaLabs
// SPDX-License-Identifier: MIT

import { identifier, scan, type Token } from "./lexer";

export const records = new Set(["struct", "class", "interface", "enum", "bitflags", "oneof", "type"]);
export const iterationAttributes = new Set(["iter_view", "iter_sparse_view", "iter_map", "iter_sparse_map", "iter_cursor"]);
const continued = new Set([".", "?.", "??", "&&", "||", ":", "+", "-", "*", "/", "%", "&", "|", "^", "=", "!", "<", ">", "as", "is"]);
export const keywords = new Set([
    ...records, "var", "const", "static", "func", "from", "import", "export", "as", "is",
    "if", "else", "for", "while", "in", "switch", "case", "default", "return", "return_err",
    "defer", "scoped", "pending", "unsafe", "break", "continue", "true", "false", "null", "_",
]);

export interface Site {
    file: Source;
    index: number;
    kind: string;
}

export type Constraint = number | { operator: "&" | "|"; parts: Constraint[] };

export interface Refinement {
    start: number;
    end: number;
    bound: Constraint;
}

export interface Binding extends Site {
    start: number;
    end: number;
    owner?: Binding;
    headerStart?: number;
    headerEnd?: number;
    type?: number;
    alias?: number;
    representation?: number;
    initializer?: number;
    iteration?: "key" | "value";
    iterators?: string[];
    cursor?: string;
    indexer?: Binding;
    view?: Binding;
    lengthOperator?: Binding;
    pattern?: number;
    members?: Map<string, Binding[]>;
    parameters?: Binding[];
    generics?: Binding[];
    refinements?: Refinement[];
    constraint?: Constraint;
    bases?: number[];
    payload?: number[];
}

export interface Import {
    path: string[];
    name?: string;
    alias: number;
    exported: boolean;
}

// Conditional compilation can introduce the same name more than once.
function add<T>(table: Map<string, T[]>, name: string, value: T): void {
    const entries = table.get(name);
    if (entries) {
        entries.push(value);
    } else {
        table.set(name, [value]);
    }
}

export class Source {
    readonly tokens: Token[];
    readonly occurrences = new Map<string, number[]>();
    readonly declarations = new Map<number, Binding>();
    readonly names = new Map<string, Binding[]>();
    readonly globals = new Map<string, Binding[]>();
    readonly imports = new Map<string, Import[]>();
    readonly imported = new Map<number, Import>();
    readonly paths = new Map<number, string[]>();
    readonly attributes = new Map<number, number>();
    readonly directives = new Set<number>();
    readonly globalMacros = new Map<string, Binding[]>();
    readonly bodies = new Map<number, Binding>();
    private readonly expressionEnds = new Map<number, number>();
    readonly switches = new Map<number, number>();
    readonly arms = new Map<number, number>();
    readonly platforms = new Set<number>();

    constructor(readonly path: string, readonly source: string) {
        this.tokens = scan(source);
        for (let i = 0; i < this.tokens.length; i++) {
            const word = this.text(i);
            if (identifier(word)) {
                add(this.occurrences, word, i);
            } else if (word === "@") {
                let last = i + 1;
                while (this.text(last + 1) === "." && identifier(this.text(last + 2))) {
                    last += 2;
                }
                this.attributes.set(i, last);
            }
        }
        this.parse();
    }

    text(i: number): string {
        return this.tokens[i]?.text ?? "";
    }

    parent(i: number): number {
        return this.tokens[i]?.parent ?? -1;
    }

    end(i: number): number {
        const close = this.expressionEnds.get(i) ?? this.tokens[i]?.pair;
        return close > i ? close : this.tokens.length;
    }

    after(i: number): number {
        return Math.max(i, this.tokens[i]?.pair ?? -1) + 1;
    }

    sameLine(i: number, j: number): boolean {
        return this.tokens[i]?.line === this.tokens[j]?.line;
    }

    unqualified(i: number): number {
        while (this.attributes.has(i)) {
            i = this.attributes.get(i)! + 1;
            if (this.text(i) === "(") {
                i = this.after(i);
            }
        }
        return i;
    }

    typeEnd(i: number): number {
        i = this.unqualified(i);
        if (!identifier(this.text(i))) {
            return i;
        }
        for (;;) {
            i++;
            if (this.text(i) === "<") {
                i = this.after(i);
            }
            if (this.text(i) !== "." || !identifier(this.text(i + 1))) {
                break;
            }
            i++;
        }
        while (this.text(i) === "?" || this.text(i) === "[") {
            i = this.after(i);
        }
        return i;
    }

    enclosing(i: number, kinds: Set<string>): Binding | undefined {
        for (let p = this.parent(i); p >= 0; p = this.parent(p)) {
            const decl = this.bodies.get(p);
            if (decl && kinds.has(decl.kind)) {
                return decl;
            }
        }
    }

    locals(i: number): Binding[] {
        const candidates = this.names.get(this.text(i));
        const nearest = candidates?.findLast(item => item.start <= i && i < item.end);
        if (!candidates || !nearest) {
            return [];
        }
        return candidates.filter(item => item.end === nearest.end && item.start <= i &&
            this.parent(item.index) === this.parent(nearest.index));
    }

    private bind(index: number, kind: string, start: number, end: number, owner?: Binding): Binding {
        const decl: Binding = { file: this, index, kind, start, end, owner };
        const name = this.text(index);
        if (!identifier(name) || name === "_") {
            return decl;
        }
        this.declarations.set(index, decl);
        if (owner) {
            add(owner.members!, name, decl);
            if (kind !== "enumMember") {
                return decl;
            }
        } else if (start === 0) {
            add(this.globals, name, decl);
            return decl;
        }
        add(this.names, name, decl);
        return decl;
    }

    private parse(): void {
        for (let i = 0; i < this.tokens.length; i++) {
            const word = this.text(i);
            const p = this.parent(i);
            const owner = this.bodies.get(p);
            if (word === "#") {
                i = this.directive(i);
            } else if (word === "@") {
                i = this.attributes.get(i)!;
            } else if (!identifier(word) || this.text(i - 1) === "." || this.text(i - 1) === "?.") {
                continue;
            } else if (p < 0 && (word === "from" || word === "import") &&
                (!this.sameLine(i - 1, i) || this.text(i - 1) === ";")) {
                i = this.importStatement(i);
            } else if (records.has(word) && (p < 0 || owner?.kind === "class" || owner?.kind === "struct" ||
                word === "type" && (owner?.kind === "interface" || owner?.kind === "oneof"))) {
                i = this.record(i, owner);
            } else if (word === "func" && identifier(this.text(i + 1))) {
                const record = owner?.members ? owner : undefined;
                const fn = this.bind(i + 1, record ? "method" : "function", 0, this.tokens.length, record);
                if (record) {
                    const operator = this.attributeArgument(i, "operator");
                    if (operator !== undefined && this.text(operator) === "index") {
                        record.indexer = fn;
                    } else if (operator !== undefined && this.text(operator) === "len") {
                        record.lengthOperator = fn;
                    } else if (operator !== undefined && this.text(operator) === "view") {
                        record.view = fn;
                        record.iterators ??= [this.text(fn.index)];
                    }
                }
                i = this.signature(i + 2, fn);
            } else if (word === "var" || word === "const") {
                i = this.variables(i, owner && records.has(owner.kind) ? owner : undefined);
            } else if (owner && ["enum", "bitflags", "oneof"].includes(owner.kind) && word !== "static") {
                i = this.variant(i, owner);
            } else if (word === "switch") {
                this.switchArms(i);
            } else if (word === "is") {
                this.guardPattern(i);
            } else if (word === "for" || word === "while" || word === "if") {
                this.condition(i);
            } else if (this.text(i + 1) === ":=" && !this.declarations.has(i)) {
                const end = this.scopeEnd(i);
                const next = this.initializerEnd(i + 2, end);
                const local = this.bind(i, "variable", next, end);
                local.initializer = i + 2;
                local.headerEnd = next;
            }
        }
    }

    private importStatement(i: number): number {
        const qualified = this.text(i) === "import";
        const path: string[] = [];
        do {
            i++;
            path.push(this.text(i));
            this.paths.set(i, path);
            i++;
        } while (this.text(i) === ".");
        if (qualified) {
            const alias = this.text(i) === "as" ? i + 1 : i - 1;
            const entry = { path, alias, exported: false };
            add(this.imports, this.text(alias), entry);
            this.imported.set(alias, entry);
            return alias;
        }
        const exported = this.text(i++) === "export";
        const grouped = this.text(i) === "(";
        if (grouped) {
            i++;
        }
        while (identifier(this.text(i))) {
            const name = this.text(i);
            const alias = this.text(i + 1) === "as" ? i + 2 : i;
            const entry = { path, name, alias, exported };
            this.imported.set(i, entry);
            this.imported.set(alias, entry);
            add(this.imports, this.text(alias), entry);
            i = alias + 1;
            if (this.text(i) !== "," || (!grouped && !this.sameLine(i, i + 1))) {
                break;
            }
            i++;
        }
        return i - 1;
    }

    private directive(i: number): number {
        const command = this.text(i + 1);
        this.directives.add(i + 1);
        const name = i + 2;
        let end = name;
        while (end < this.tokens.length && (this.sameLine(end - 1, end) || this.text(end - 1) === "\\")) {
            end++;
        }
        if (command === "platform") {
            for (let j = name; j < end; j++) {
                if (identifier(this.text(j))) {
                    this.platforms.add(j);
                }
            }
        } else if (command === "define" || command === "global_define") {
            const macro = this.bind(name, "macro", name, this.tokens.length);
            macro.headerStart = i;
            macro.headerEnd = end;
            if (command === "global_define") {
                add(this.globalMacros, this.text(name), macro);
            }
            const open = name + 1;
            if (this.text(open) === "(" && this.tokens[name].offset + this.text(name).length === this.tokens[open].offset) {
                for (let j = open + 1; j < Math.min(end, this.end(open)); j += 2) {
                    this.bind(j, "parameter", j, end);
                }
            } else if (open < end) {
                macro.initializer = open;
            }
        } else if (command === "undef" || command === "global_undef") {
            for (const decl of this.locals(name)) {
                if (decl.kind === "macro") {
                    decl.end = end;
                }
            }
            if (command === "global_undef") {
                this.globalMacros.delete(this.text(name));
            }
        }
        return end - 1;
    }

    private constraint(i: number, operator: "&" | "|" = "|", depth = 0): [Constraint, number] {
        const parts: Constraint[] = [];
        for (;;) {
            if (operator === "|") {
                const [part, next] = this.constraint(i, "&", depth);
                parts.push(part);
                i = next;
            } else if (this.text(i) === "(" && this.tokens[i].pair > i) {
                // A partially written source file can exceed the compiler nesting limit.
                parts.push(depth < 128 ? this.constraint(i + 1, "|", depth + 1)[0] : i);
                i = this.after(i);
            } else {
                parts.push(i);
                i = this.typeEnd(i);
            }
            if (this.text(i) !== operator) {
                break;
            }
            i++;
        }
        return [parts.length === 1 ? parts[0] : { operator, parts }, i];
    }

    private typeParameters(i: number, decl: Binding, first?: number): number {
        if (this.text(i) !== "<") {
            return i;
        }
        decl.generics = [];
        first ??= [...this.attributeArguments(decl.index - 1, "always")].at(-1) ?? i + 1;
        const end = this.end(i);
        for (let j = i + 1; j < end; j++) {
            j = this.unqualified(j);
            const constant = this.text(j) === "const";
            if (constant) {
                j++;
            }
            // A preceding bound may refer to a later parameter.
            const param = this.bind(j, constant ? "constant" : "typeParameter", first, end);
            param.headerStart = constant ? j - 1 : j;
            decl.generics.push(param);
            if (constant) {
                param.type = j + 1;
                j = this.typeEnd(j + 1);
            } else {
                [param.constraint, j] = this.constraint(j + 1);
            }
            if (this.text(j) === "=") {
                if (constant) {
                    param.initializer = j + 1;
                } else {
                    param.type = j + 1;
                }
                j = this.typeEnd(j + 1);
            }
            param.headerEnd = j;
            if (this.text(j) !== ",") {
                break;
            }
        }
        return this.after(i);
    }

    // Give an expression body the same lexical scope as a block. Move
    // only its top-level tokens, preserving nested calls and switch arms.
    private expressionBody(arrow: number): void {
        const limit = this.end(this.parent(arrow));
        let i = arrow + 1;
        while (i < limit && this.text(i) !== ";") {
            if (i > arrow + 1 && !this.sameLine(i - 1, i) && this.text(i) !== "." &&
                (this.tokens[i - 1].pair >= 0 || !continued.has(this.text(i - 1)))) {
                break;
            }
            this.tokens[i].parent = arrow;
            const next = this.after(i);
            if (next > i + 1) {
                this.tokens[next - 1].parent = arrow;
            }
            i = next;
        }
        this.expressionEnds.set(arrow, i);
    }

    private body(i: number, decl: Binding): number {
        decl.headerStart = decl.index - 1;
        decl.headerEnd = i;
        const hasBody = this.text(i) === "{" || this.expressionEnds.has(i);
        const end = hasBody ? this.end(i) : i;
        for (const param of decl.generics ?? []) {
            param.end = end;
        }
        for (const param of decl.parameters ?? []) {
            param.end = end;
        }
        if (hasBody) {
            this.bodies.set(i, decl);
        }
        return hasBody ? i : i - 1;
    }

    private attributeArgument(i: number, attribute: string): number | undefined {
        return this.attributeArguments(i, attribute).next().value;
    }

    private *attributeArguments(i: number, attribute: string): Generator<number, undefined> {
        if (this.text(i - 1) === "static") {
            i--;
        }
        for (let j = i - 1; j >= 0;) {
            const name = this.text(j) === ")" ? this.tokens[j].pair - 1 : j;
            let start = name - 1;
            while (this.text(start) === ".") {
                start -= 2;
            }
            if (this.attributes.get(start) !== name) {
                break;
            }
            if (start + 1 === name && this.text(name) === attribute && this.text(name + 1) === "(") {
                yield name + 2;
            }
            j = start - 1;
        }
    }

    private record(i: number, owner?: Binding): number {
        const decl = this.bind(i + 1, this.text(i), 0, this.tokens.length, owner);
        decl.members = new Map();
        for (const attr of iterationAttributes) {
            const first = this.attributeArgument(i, attr);
            if (first === undefined) {
                continue;
            }
            if (attr === "iter_cursor") {
                decl.cursor = this.text(first);
            } else {
                decl.iterators = [this.text(first)];
                if (attr === "iter_map" || attr === "iter_sparse_map") {
                    decl.iterators.push(this.text(first + 2));
                }
            }
            break;
        }
        i = this.typeParameters(i + 2, decl);
        if (decl.kind === "type") {
            if (this.text(i) === "=") {
                if (this.text(i + 1) === "func") {
                    return this.signature(i + 2, decl);
                }
                const [bound, end] = this.constraint(i + 1);
                if (typeof bound === "number") {
                    decl.alias = bound;
                } else {
                    decl.constraint = bound;
                }
                return this.body(end, decl);
            }
            if (owner?.kind === "interface") {
                [decl.constraint, i] = this.constraint(i);
                return this.body(i, decl);
            }
            decl.representation = i++;
        }
        if (this.text(i) === ":") {
            decl.bases = [];
            do {
                decl.bases.push(++i);
                i = this.typeEnd(i);
            } while (this.text(i) === ",");
        }
        return this.body(i, decl);
    }

    private signature(i: number, decl: Binding): number {
        const guards = [...this.attributeArguments(decl.index - 1, "always")];
        const start = guards.at(-1) ?? i + 1;
        i = this.typeParameters(i, decl, start);
        if (this.text(i) !== "(") {
            return i - 1;
        }
        this.parameters(i, decl);
        i = this.after(i);
        if (this.text(decl.index) === "new" && this.text(i) === ":" &&
            this.text(i + 1) === "base" && this.text(i + 2) === "." && this.text(i + 3) === "new" && this.text(i + 4) === "(") {
            i = this.after(i + 4);
            if (this.text(i) === "?") {
                i++;
            }
        }
        if ((identifier(this.text(i)) && !keywords.has(this.text(i))) || (this.text(i) === "@" && this.sameLine(i - 1, i))) {
            decl.type = i;
            i = this.typeEnd(i);
        }
        if (this.text(i) === "=>") {
            this.expressionBody(i);
        }
        const last = this.body(i, decl);
        const end = this.bodies.has(i) ? this.end(i) : i;
        // All clauses apply throughout the signature and body. Attach the
        // interval to the parameter, keeping the receiver's own bound intact.
        for (const first of guards) {
            const close = this.end(first - 1);
            for (let j = first; j < close; j = this.after(j)) {
                if ((j !== first && this.text(j - 1) !== "&&") || this.text(j + 1) !== "is") {
                    continue;
                }
                const param = this.locals(j).find(binding => binding.kind === "typeParameter");
                if (param) {
                    const [bound] = this.constraint(j + 2);
                    (param.refinements ??= []).push({ start, end, bound });
                }
            }
        }
        return last;
    }

    private parameters(open: number, decl: Binding): void {
        decl.parameters = [];
        const close = this.end(open);
        let i = this.unqualified(open + 1);
        while (i < close && identifier(this.text(i))) {
            const first = i;
            while (this.text(i + 1) === ",") {
                i += 2;
            }
            const type = i + 1;
            for (let j = first; j <= i; j += 2) {
                const param = this.bind(j, "parameter", open, close);
                param.headerStart = first;
                param.headerEnd = this.typeEnd(type);
                param.type = type;
                decl.parameters.push(param);
            }
            i = this.typeEnd(type);
            if (this.text(i) === "=") {
                while (i < close && this.text(i) !== ",") {
                    i = this.after(i);
                }
            }
            if (this.text(i) !== ",") {
                break;
            }
            i = this.unqualified(i + 1);
        }
    }

    private variant(i: number, owner: Binding): number {
        const parent = this.parent(i);
        const variant = this.bind(i, "enumMember", parent, this.end(parent), owner);
        if (this.text(i + 1) === "(") {
            const open = i + 1;
            variant.headerEnd = this.after(open);
            const first = this.unqualified(open + 1);
            if (this.typeEnd(first) === this.end(open)) {
                variant.payload = [first];
            } else {
                this.parameters(open, variant);
                variant.payload = variant.parameters!.map(p => p.type!);
            }
            return this.after(open) - 1;
        }
        if (this.text(i + 1) === "=") {
            while (this.sameLine(i, i + 1) && ![",", ";", "}"].includes(this.text(i + 1))) {
                i = this.after(i + 1) - 1;
            }
        }
        variant.headerEnd = i + 1;
        return i;
    }

    // A local becomes visible after its initializer, as in parser := parser(...).
    private initializerEnd(i: number, close: number): number {
        while (i < close && this.text(i) !== ";" && (this.sameLine(i - 1, i) || this.text(i) === ".")) {
            i = this.after(i);
        }
        return i;
    }

    private variables(i: number, owner?: Binding): number {
        const kind = owner ? "property" : this.text(i) === "const" ? "constant" : "variable";
        const end = this.scopeEnd(i);
        const global = this.parent(i) < 0;
        const grouped = this.text(i + 1) === "(";
        const close = grouped ? this.end(i + 1) : end;
        i += grouped ? 2 : 1;
        do {
            const first = this.unqualified(i);
            if (!identifier(this.text(first))) {
                break;
            }
            i = first;
            while (this.text(i + 1) === ",") {
                i += 2;
            }
            const type = ++i;
            i = this.typeEnd(type);
            const initial = this.text(i) === "=" || this.text(i) === ":=";
            const next = initial ? this.initializerEnd(i + 1, close) : i;
            for (let j = first; j < type; j += 2) {
                const item = this.bind(j, kind, global ? 0 : next, end, owner);
                item.headerStart = grouped ? first : first - 1;
                item.headerEnd = next;
                if (type !== i) {
                    item.type = type;
                }
                if (initial) {
                    item.initializer = i + 1;
                }
            }
            i = next;
            if (this.text(i) === ";") {
                i++;
            }
        } while (grouped && i < close);
        return i - 1;
    }

    private scopeEnd(i: number): number {
        const parent = this.parent(i);
        if (this.switches.has(parent)) {
            for (let j = i - 1; j > parent; j--) {
                const end = this.arms.get(j);
                if (end !== undefined && end > i) {
                    return end;
                }
            }
        }
        return this.end(parent);
    }

    private blockAfter(i: number): number {
        while (i < this.tokens.length && !["{", "}", ";"].includes(this.text(i))) {
            i = this.after(i);
        }
        return this.text(i) === "{" ? i : -1;
    }

    private condition(i: number): void {
        let start = i + 1;
        let first = this.unqualified(start);
        let last = first;
        let next = first + 1;
        if (this.text(i) === "for") {
            // A shared mode precedes the entire pair. Individual modes
            // are inside the parentheses around a single binding.
            const attr = this.attributes.get(start);
            if (attr !== undefined && this.text(attr + 1) === "(") {
                start = attr + 1;
                first = start + 1;
                last = first + 2;
                next = this.after(start);
            } else {
                if (this.text(start) === "(") {
                    first = last = this.unqualified(start + 1);
                    next = this.after(start);
                }
                if (this.text(next) === ",") {
                    const second = next + 1;
                    last = this.text(second) === "(" ? this.unqualified(second + 1) : second;
                    next = this.after(second);
                }
            }
        }
        const op = this.text(next);
        if (op !== "in" && op !== ":=") {
            return;
        }
        const value = next + 1;
        const open = this.blockAfter(value);
        if (open < 0) {
            return;
        }
        const item = this.bind(last, "variable", open, this.end(open));
        item.initializer = value;
        if (op === "in") {
            item.iteration = "value";
        }
        if (first !== last) {
            const key = this.bind(first, "variable", open, this.end(open));
            if (["zip_shortest", "zip_equal"].includes(this.text(value)) && this.text(value + 1) === "(") {
                key.iteration = "value";
                key.initializer = value + 2;
                for (let token = value + 2; token < this.end(value + 1); token = this.after(token)) {
                    if (this.text(token) === ",") {
                        item.initializer = token + 1;
                        break;
                    }
                }
            } else {
                key.initializer = value;
                key.iteration = "key";
            }
        }
    }

    private switchArms(i: number): void {
        const open = this.blockAfter(i + 1);
        if (open < 0) {
            return;
        }
        this.switches.set(open, i + 1);
        const close = this.end(open);
        let start = open + 1;
        const statement = ["case", "default"].includes(this.text(start));
        while (start < close) {
            let sep = start;
            while (sep < close && this.text(sep) !== (statement ? ":" : "=>")) {
                sep = this.after(sep);
            }
            let end = sep + 1;
            while (end < close && !(statement ? ["case", "default"].includes(this.text(end)) : this.text(end) === ",")) {
                end = this.after(end);
            }
            this.arms.set(start, end);
            this.captures(start, sep, end);
            start = statement ? end : end + 1;
        }
    }

    private guardPattern(i: number): void {
        let member = this.typeEnd(i + 1);
        if (this.text(member) === ".") {
            member += 2;
        }
        if (this.text(member) === "(") {
            let block = this.after(member);
            while (this.text(block) === ")") {
                block++;
            }
            if (this.text(block) === "{") {
                this.captures(member, this.end(member), this.end(block));
            }
        }
    }

    private captures(start: number, sep: number, end: number): void {
        for (let j = start + 1; j < sep; j++) {
            if (identifier(this.text(j)) && !keywords.has(this.text(j)) &&
                this.text(this.parent(j)) === "(" && ["(", ","].includes(this.text(j - 1)) &&
                [")", ","].includes(this.text(j + 1))) {
                this.bind(j, "variable", sep, end).pattern = this.parent(j) - 1;
            }
        }
    }
}
