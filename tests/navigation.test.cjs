// Artoria (ATL) - Copyright (c) 2026 ArtoriaLabs
// SPDX-License-Identifier: MIT

const assert = require("node:assert/strict");
const { join } = require("node:path");
const { test } = require("node:test");
const { Intrinsic } = require("../dist/builtins");
const { describe } = require("../dist/hover");
const { Project } = require("../dist/project");
const { Resolver } = require("../dist/resolver");

async function open(source) {
    const project = new Project(true, process.env.ATL_STDLIB);
    const path = join(__dirname, "example.atl");
    project.open(path, source);
    const file = project.file(path);
    await project.dependencies(file);
    assert.ok(project.builtinSource(), "Set ATL_STDLIB to an ATL SDK's stdlib directory");
    return { project, file };
}

function definition(resolver, file, word, occurrence = 0) {
    const index = file.occurrences.get(word)[occurrence];
    const target = resolver.resolve(file, index);
    assert.ok(target, `Unresolved ${word} at line ${file.tokens[index].line + 1}`);
    return target instanceof Intrinsic ? target.definition : target;
}

test("primitive, alias and source definitions follow the active SDK snapshots", async () => {
    const { project, file } = await open(`
func collect(text string, value byte, offset int32) Result<@owned bytes> {
    pending data := bytes.new()?
    data.append(value)?
    data.extend(text.trim_space().bytes())?
    return move(data)
}
`);
    const resolver = new Resolver(project);
    const builtin = project.builtinSource();
    const alias = definition(resolver, file, "bytes");
    for (const word of ["byte", "int32", "Result", "owned"]) {
        assert.equal(definition(resolver, file, word).file, builtin);
    }
    assert.equal(alias.file, builtin);
    assert.equal(definition(resolver, file, "bytes", 1), alias);
    const projection = definition(resolver, file, "bytes", 2);
    assert.notEqual(projection, alias);
    assert.equal(projection.file, builtin);
    const list = definition(resolver, builtin, "List");
    const append = definition(resolver, file, "append");
    assert.equal(append.owner, list);
    assert.equal(definition(resolver, file, "new").owner, list);
    assert.equal(definition(resolver, file, "extend").owner, list);
    assert.equal(definition(resolver, file, "trim_space").owner, definition(resolver, file, "string"));

    const uses = resolver.references(resolver.resolveAll(builtin, alias.index), false);
    assert.deepEqual(uses.filter(use => use.file === file).map(use => use.index),
        file.occurrences.get("bytes").slice(0, 2));

    const note = "An unsaved declaration note.";
    project.open(builtin.path, builtin.source.replace("type bytes", `// ${note}\ntype bytes`));
    project.open(list.file.path, "\n" + list.file.source);
    const updated = new Resolver(project);
    const hover = describe(definition(updated, file, "bytes"));
    assert.ok(hover.documentation.includes(note));
    assert.equal(definition(updated, file, "append").file, project.file(list.file.path));
});

test("generic cursor items and separate zip bindings preserve their concrete fields", async () => {
    const { project, file } = await open(`
from std.generics import Any
from std.iter import Step

struct Pixel {
    var color uint8
}
struct Cursor<T Any> {
    @no_heap
    func next() Step<T> {
        return Step<T>.End
    }
}
@iter_cursor(cursor)
struct Pixels {
    @pure
    func cursor() Cursor<Pixel> {
        return Cursor<Pixel>{}
    }
}
func paint(src Pixels, @borrow_mut dst List<Pixel>, colors byte[]) Result {
    for pixel in src {
        println(pixel.color)
    }
    for (@borrow_mut pixel), (value) in zip_equal(dst, colors)? {
        pixel.color = value
    }
}
`);
    const resolver = new Resolver(project);
    const field = definition(resolver, file, "color");
    assert.equal(definition(resolver, file, "color", 1), field);
    assert.equal(definition(resolver, file, "color", 2), field);
    assert.equal(definition(resolver, file, "value", 1), definition(resolver, file, "value"));
});
