// Artoria (ATL) - Copyright (c) 2026 ArtoriaLabs
// SPDX-License-Identifier: MIT

import * as vscode from "vscode";
import { Intrinsic } from "./builtins";
import { decorate, legend, semanticTokens } from "./highlight";
import { describe } from "./hover";
import { identifier } from "./lexer";
import { Project } from "./project";
import { Resolver } from "./resolver";
import { Site, Source } from "./source";

const selector = { language: "atl", scheme: "file" };
const pattern = "**/{*.atl,atl.mod}";
const exclude = "**/{.git,.local-*,node_modules,external-references}/**";

function location(site: Site): vscode.Location {
    const t = site.file.tokens[site.index];
    return new vscode.Location(vscode.Uri.file(site.file.path),
        new vscode.Range(t.line, t.column, t.line, t.column + t.text.length));
}

function tokenAt(file: Source, offset: number): number {
    let low = 0;
    let high = file.tokens.length;
    while (low < high) {
        const mid = (low + high) >>> 1;
        if (file.tokens[mid].offset <= offset) {
            low = mid + 1;
        } else {
            high = mid;
        }
    }
    for (const i of [low - 1, low - 2]) {
        const t = file.tokens[i];
        if (t && identifier(t.text) && offset <= t.offset + t.text.length) {
            return i;
        }
    }
    return -1;
}

function matches(doc: vscode.TextDocument): boolean {
    return doc.languageId === "atl" && doc.uri.scheme === "file";
}

export function activate(context: vscode.ExtensionContext): void {
    const { workspace, window, languages } = vscode;
    const changed = new vscode.EventEmitter<void>();
    const style = window.createTextEditorDecorationType({ color: new vscode.ThemeColor("artoria.attribute") });
    const watcher = workspace.createFileSystemWatcher(pattern);
    let project: Project;
    let ready: Promise<void>;
    let timer: NodeJS.Timeout | undefined;

    function decorateVisible(): void {
        for (const editor of window.visibleTextEditors) {
            const file = project.file(editor.document.uri.fsPath);
            if (file && matches(editor.document)) {
                decorate(editor, file, style);
            }
        }
    }

    function refreshColors(): void {
        clearTimeout(timer);
        timer = setTimeout(() => {
            decorateVisible();
            changed.fire();
        }, 100);
    }

    async function index(current: Project): Promise<void> {
        const uris = await workspace.findFiles(pattern, exclude);
        await current.index(uris.filter(uri => uri.scheme === "file").map(uri => uri.fsPath));
        if (project === current) {
            refreshColors();
        }
    }

    function rebuild(): void {
        const stdlib = workspace.getConfiguration("artoria").get<string>("stdlibPath");
        project = new Project(workspace.isTrusted, stdlib);
        for (const doc of workspace.textDocuments) {
            if (matches(doc)) {
                project.open(doc.uri.fsPath, doc.getText());
            }
        }
        decorateVisible();
        ready = index(project);
    }

    function updateDependencies(path: string): void {
        const current = project;
        const file = current.file(path);
        if (path.endsWith("atl.mod")) {
            ready = ready.then(() => current.index([]));
        } else if (file) {
            ready = ready.then(() => {
                if (current.file(path) === file) {
                    return current.dependencies(file);
                }
            });
        }
        refreshColors();
    }

    function edited(doc: vscode.TextDocument): void {
        if (matches(doc)) {
            project.open(doc.uri.fsPath, doc.getText());
            updateDependencies(doc.uri.fsPath);
        }
    }

    async function refresh(uri: vscode.Uri): Promise<void> {
        const path = uri.fsPath;
        if (/(?:^|[\\/])(?:\.git|\.local-[^\\/]+|node_modules|external-references)[\\/]/.test(path)) {
            return;
        }
        await project.refresh(path);
        updateDependencies(path);
    }

    async function navigate(doc: vscode.TextDocument, pos: vscode.Position, cancel: vscode.CancellationToken,
        references?: vscode.ReferenceContext): Promise<vscode.Location[] | undefined> {
        await ready;
        const file = project.file(doc.uri.fsPath);
        if (!file || cancel.isCancellationRequested) {
            return;
        }
        const i = tokenAt(file, doc.offsetAt(pos));
        const resolver = new Resolver(project);
        const targets = resolver.resolveAll(file, i);
        if (!targets.length) {
            return;
        }
        if (!references && !file.declarations.has(i)) {
            const definitions: vscode.Location[] = [];
            for (const target of targets) {
                if (target instanceof Source) {
                    definitions.push(new vscode.Location(vscode.Uri.file(target.path), new vscode.Position(0, 0)));
                } else {
                    definitions.push(location(target instanceof Intrinsic ? target.definition : target));
                }
            }
            if (definitions.length) {
                return definitions;
            }
        }
        return resolver.references(targets, references?.includeDeclaration ?? false).map(location);
    }

    async function hover(doc: vscode.TextDocument, pos: vscode.Position,
        cancel: vscode.CancellationToken): Promise<vscode.Hover | undefined> {
        await ready;
        const file = project.file(doc.uri.fsPath);
        if (!file || cancel.isCancellationRequested) {
            return;
        }
        const index = tokenAt(file, doc.offsetAt(pos));
        if (index < 0) {
            return;
        }
        const contents: vscode.MarkdownString[] = [];
        const seen = new Set<string>();
        for (const target of new Resolver(project, false).resolveAll(file, index)) {
            if (target instanceof Source) {
                const path = file.paths.get(index) ?? file.imports.get(file.text(index))?.[0]?.path;
                if (path) {
                    contents.push(new vscode.MarkdownString().appendCodeblock("import " + path.join("."), "atl"));
                }
                continue;
            }
            const info = describe(target instanceof Intrinsic ? target.definition : target);
            const text = new vscode.MarkdownString().appendCodeblock(info.signature, "atl");
            if (info.documentation) {
                text.appendMarkdown("\n\n").appendText(info.documentation);
            }
            if (!seen.has(text.value)) {
                seen.add(text.value);
                contents.push(text);
            }
        }
        if (contents.length) {
            const token = file.tokens[index];
            return new vscode.Hover(contents, new vscode.Range(token.line, token.column,
                token.line, token.column + token.text.length));
        }
    }

    rebuild();
    context.subscriptions.push(
        style, watcher, changed, { dispose: () => clearTimeout(timer) },
        watcher.onDidCreate(refresh), watcher.onDidChange(refresh), watcher.onDidDelete(refresh),
        workspace.onDidChangeWorkspaceFolders(rebuild),
        workspace.onDidGrantWorkspaceTrust(rebuild),
        workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration("artoria.stdlibPath")) {
                rebuild();
            }
        }),
        workspace.onDidOpenTextDocument(edited),
        workspace.onDidChangeTextDocument(e => {
            if (e.contentChanges.length) {
                edited(e.document);
            }
        }),
        workspace.onDidCloseTextDocument(doc => {
            if (matches(doc)) {
                project.close(doc.uri.fsPath);
                void refresh(doc.uri);
            }
        }),
        window.onDidChangeVisibleTextEditors(decorateVisible),
        languages.registerHoverProvider(selector, { provideHover: hover }),
        languages.registerDefinitionProvider(selector, { provideDefinition: navigate }),
        languages.registerReferenceProvider(selector, {
            provideReferences: (doc, pos, info, token) => navigate(doc, pos, token, info),
        }),
        languages.registerDocumentSemanticTokensProvider(selector, {
            onDidChangeSemanticTokens: changed.event,
            async provideDocumentSemanticTokens(doc, token) {
                await ready;
                const file = project.file(doc.uri.fsPath);
                if (file && !token.isCancellationRequested) {
                    return semanticTokens(file, new Resolver(project, false));
                }
            },
        }, legend),
    );
}
