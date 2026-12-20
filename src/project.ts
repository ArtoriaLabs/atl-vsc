// Artoria (ATL) - Copyright (c) 2026 ArtoriaLabs
// SPDX-License-Identifier: MIT

import { readFile } from "node:fs/promises";
import { delimiter, dirname, join, resolve, sep } from "node:path";
import { type Binding, type Import, Source } from "./source";

function key(path: string): string {
    return process.platform === "win32" ? path.toLowerCase() : path;
}

interface Manifest {
    name: string;
    root: string;
    requirements: { path: string; alias?: string }[];
}

function manifest(path: string, text: string): Manifest {
    const root = dirname(path);
    const name = /^\s*module\s+(\w+)/m.exec(text)?.[1] ?? "";
    const requirements = [];
    for (const match of text.matchAll(/^\s*require[ \t]+(?:"([^"]+)"|(\S+))(?:[ \t]+as[ \t]+(\w+))?/gm)) {
        requirements.push({ path: resolve(root, match[1] ?? match[2]), alias: match[3] });
    }
    return { root, name, requirements };
}

function directoryEntry(path: string): string {
    return join(path.slice(0, -".atl".length), "export.atl");
}

async function read(path: string): Promise<string | undefined> {
    try {
        return await readFile(path, "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            console.warn("ATL could not read", path, error);
        }
    }
}

// Source files are immutable snapshots. Edits replace only the changed file.
export class Project {
    readonly files = new Map<string, Source>();
    private readonly manifests = new Map<string, Manifest>();
    private readonly searched = new Set<string>();
    private readonly loading = new Map<string, Promise<void>>();
    private readonly searchPaths: string[];
    private readonly moduleOf = new Map<string, Manifest | null>();
    private readonly opened = new Set<string>();
    private stdlib?: string;
    private readonly searchedStdlib = new Set<string>();

    constructor(readonly trusted: boolean, stdlib?: string) {
        this.stdlib = stdlib || undefined;
        this.searchPaths = (process.env.PATH ?? "").split(delimiter).filter(Boolean);
    }

    file(path: string): Source | undefined {
        return this.files.get(key(path));
    }

    private update(path: string, text: string): void {
        if (path.endsWith("atl.mod")) {
            this.manifests.set(key(dirname(path)), manifest(path, text));
            this.moduleOf.clear();
        }
        this.files.set(key(path), new Source(path, text));
    }

    open(path: string, text: string): void {
        this.opened.add(key(path));
        this.update(path, text);
    }

    close(path: string): void {
        this.opened.delete(key(path));
    }

    async refresh(path: string): Promise<void> {
        const id = key(path);
        if (this.opened.has(id)) {
            return;
        }
        const text = await read(path);
        if (!this.opened.has(id)) {
            if (text !== undefined) {
                this.update(path, text);
            } else {
                this.files.delete(id);
                if (path.endsWith("atl.mod")) {
                    this.manifests.delete(key(dirname(path)));
                    this.moduleOf.clear();
                }
            }
        }
    }

    private async load(path: string): Promise<void> {
        const id = key(path);
        if (this.loading.has(id)) {
            return this.loading.get(id);
        }
        if (this.files.has(id) || this.searched.has(id)) {
            return;
        }
        this.searched.add(id);
        const job = this.refresh(path);
        this.loading.set(id, job);
        await job;
        this.loading.delete(id);
    }

    async index(paths: string[]): Promise<void> {
        for (let start = 0; start < paths.length; start += 32) {
            await Promise.all(paths.slice(start, start + 32).map(path => this.load(path)));
        }
        for (const file of this.files.values()) {
            await this.dependencies(file);
        }
    }

    private module(path: string): Manifest | null {
        const folder = dirname(path);
        const id = key(folder);
        const cached = this.moduleOf.get(id);
        if (cached !== undefined) {
            return cached;
        }
        const mod = this.manifests.get(id) ?? (folder === path ? null : this.module(folder));
        this.moduleOf.set(id, mod);
        return mod;
    }

    private async discover(path: string): Promise<void> {
        let folder = dirname(path);
        while (true) {
            await this.load(join(folder, "atl.mod"));
            if (this.manifests.has(key(folder)) || dirname(folder) === folder) {
                break;
            }
            folder = dirname(folder);
        }
        const mod = this.module(path);
        if (mod) {
            await Promise.all(mod.requirements.map(dep => this.load(join(dep.path, "atl.mod"))));
        }
        if (!this.stdlib) {
            this.stdlib = [...this.manifests.values()].find(m => m.name === "std")?.root;
        }
    }

    private async findStdlib(path: string): Promise<void> {
        for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
            for (const folder of [join(dir, "src", "stdlib"), join(dir, "stdlib")]) {
                await this.load(join(folder, "atl.mod"));
                if (this.manifests.get(key(folder))?.name === "std") {
                    this.stdlib = folder;
                    return;
                }
            }
        }
        for (const dir of this.searchPaths) {
            const folder = resolve(dir, "stdlib");
            await this.load(join(folder, "atl.mod"));
            if (this.manifests.get(key(folder))?.name === "std") {
                this.stdlib = folder;
                return;
            }
        }
    }

    private targets(file: Source, parts: string[]): string[] {
        const [name, ...rest] = parts;
        const mod = this.module(file.path);
        const roots: string[] = [];
        if (mod?.name === name) {
            roots.push(mod.root);
        } else if (mod) {
            for (const dep of mod.requirements) {
                if ((dep.alias ?? this.manifests.get(key(dep.path))?.name) === name) {
                    roots.push(dep.path);
                }
            }
        }
        if (!roots.length && name === "std") {
            const std = this.stdlib ?? [...this.manifests.values()].find(m => m.name === "std")?.root;
            if (std) {
                roots.push(std);
            }
        }
        // Some benchmark entry points are built with modules supplied by
        // their harness. Only use an unambiguous workspace match.
        if (!roots.length) {
            const matches = [...this.manifests.values()].filter(m => m.name === name);
            if (matches.length === 1) {
                roots.push(matches[0].root);
            }
        }
        return roots.map(root => rest.length ? join(root, ...rest) + ".atl" : join(root, "atl.mod"));
    }

    async dependencies(file: Source): Promise<void> {
        if (!this.trusted || file.path.endsWith("atl.mod")) {
            return;
        }
        await this.discover(file.path);
        const folder = key(dirname(file.path));
        if (!this.stdlib && !this.searchedStdlib.has(folder)) {
            this.searchedStdlib.add(folder);
            await this.findStdlib(file.path);
        }
        if (this.stdlib) {
            await this.load(join(this.stdlib, "builtin.atl"));
        }
        const paths = new Set<string>();
        const include = (source: Source, parts: string[]) => {
            for (const path of this.targets(source, parts)) {
                if (!this.file(path) && (!path.endsWith(".atl") || !this.file(directoryEntry(path)))) {
                    paths.add(path);
                }
            }
        };
        for (const parts of new Set(file.paths.values())) {
            include(file, parts);
        }
        // The SDK exports globally visible types from their source modules.
        // Imports used only by editor signatures stay local to builtin.atl.
        const builtin = this.builtinSource();
        if (builtin && builtin !== file) {
            for (const entry of builtin.imported.values()) {
                if (entry.exported) {
                    include(builtin, entry.path);
                }
            }
        }
        await Promise.all([...paths].map(async path => {
            await this.load(path);
            if (!this.file(path) && path.endsWith(".atl")) {
                const entry = directoryEntry(path);
                await this.load(entry);
                paths.add(entry);
            }
        }));
        // Follow imports added after the initial workspace scan, including
        // dependencies outside the workspace. Loaded files break cycles.
        for (const path of paths) {
            const dependency = this.file(path);
            if (dependency) {
                await this.dependencies(dependency);
            }
        }
    }

    imported(file: Source, parts: string[]): Source[] {
        const sources: Source[] = [];
        for (const path of this.targets(file, parts)) {
            const target = this.file(path) ?? (path.endsWith(".atl") ? this.file(directoryEntry(path)) : undefined);
            if (target) {
                sources.push(target);
            }
        }
        return sources;
    }

    exported(file: Source, name: string, seen = new Set<Import>()): Binding[] {
        const declarations = [...file.globals.get(name) ?? []];
        for (const entry of file.imports.get(name) ?? []) {
            if (!entry.exported || !entry.name || seen.has(entry)) {
                continue;
            }
            seen.add(entry);
            for (const target of this.imported(file, entry.path)) {
                declarations.push(...this.exported(target, entry.name, seen));
            }
        }
        return declarations;
    }

    inStdlib(file: Source): boolean {
        const builtin = this.builtinSource();
        return !!builtin && key(file.path).startsWith(key(dirname(builtin.path)) + sep);
    }

    builtinSource(): Source | undefined {
        const root = this.stdlib ?? [...this.manifests.values()].find(m => m.name === "std")?.root;
        return root ? this.file(join(root, "builtin.atl")) : undefined;
    }
}
