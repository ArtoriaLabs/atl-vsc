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

test("inferred const maps use the SDK record without introducing a global name", async () => {
    const { project, file } = await open(`
from std.collections.frozen import FrozenMap as Commands
enum State: byte {
    idle, active
    @pure
    func running() bool => this == active
}
struct FrozenMap {
    var local bool
}
const actions := {"run": State.active, "stop": State.idle}
func use(local_map FrozenMap, other Commands<string, State>) Result {
    status := actions["run"]?
    println(status.running(), other.contains("test"), actions.contains("run"), local_map.local)
    for key, value in actions.entries() {
        println(key, value.running())
    }
}
`);
    const resolver = new Resolver(project);
    const member = definition(resolver, file, "contains");
    assert.ok(member === definition(resolver, file, "contains", 1));
    assert.ok(member.owner === definition(resolver, file, "entries").owner);
    assert.ok(member.owner !== definition(resolver, file, "local").owner);
    const method = definition(resolver, file, "running");
    assert.ok(method === definition(resolver, file, "running", 1));
    assert.ok(method === definition(resolver, file, "running", 2));
});

test("brackets and named arrays navigate to their source declarations", async () => {
    const { project, file } = await open(`
from std.collections import FixedArray as Rows, Slice
struct Cell {
    var tag byte
}
struct Window {
    var cells Cell[2]
    @operator(view) @pure
    func visible() @borrow(this) Cell[] => this.cells[..]
    @operator(len) @pure
    func count() usize => 2
}
func use(rows Rows<Cell, 2>, window Window) {
    var data Cell[2]
    var first Slice<Cell> = rows[..1]
    a := data.at(0)?
    b := first.at(0)?
    c := window[0]
    d := window[..].at(0)?
    e := rows[0]
    f := data[..][0]
    @borrow head := data[..+1]
    @borrow var tail Cell[1] = data[1..2]
    g := head.at(0)?
    h := tail.at(0)?
    println(a.tag, b.tag, c.tag, d.tag, e.tag, f.tag, g.tag, h.tag, window.len)
}
`);
    const resolver = new Resolver(project);
    const fixed = definition(resolver, file, "FixedArray");
    const slice = definition(resolver, file, "Slice");
    assert.ok(definition(resolver, file, "at").owner === fixed);
    assert.ok(definition(resolver, file, "at", 1).owner === slice);
    assert.ok(definition(resolver, file, "at", 2).owner === slice);
    assert.ok(definition(resolver, file, "at", 3).owner === fixed);
    assert.ok(definition(resolver, file, "at", 4).owner === fixed);
    assert.ok(definition(resolver, file, "len", 1) === definition(resolver, file, "count"));
    const tag = definition(resolver, file, "tag");
    for (let occurrence = 1; occurrence < file.occurrences.get("tag").length; occurrence++) {
        assert.ok(definition(resolver, file, "tag", occurrence) === tag, `tag occurrence ${occurrence}`);
    }
});

test("ranged integer declarations retain bounds on hover and have no string members", async () => {
    const { project, file } = await open(`
from std.attributes import range
@range(min: 1, max: 10**5)
type UserId int32
type UserAlias = UserId
func read(id UserAlias) usize => id.len
`);
    const resolver = new Resolver(project);
    const id = definition(resolver, file, "UserId", 1);
    assert.equal(describe(id).signature, "@range(min: 1, max: 10**5)\ntype UserId int32");
    assert.ok(definition(resolver, file, "range", 1) === definition(resolver, file, "range"));
    assert.equal(resolver.resolve(file, file.occurrences.get("len")[0]), undefined);
});

test("expression bodies scope parameters and keep implementation out of hover", async () => {
    const { project, file } = await open(`
from std.generics import Any

struct Point {
    var x int32
    func matches(value int32) bool =>
        this.x == value &&
        value >= 0
    func label(value int32) string => switch value {
        (-1, 0, 1) => "small",
        _ => "other",
    }
}
func identity<T Any>(value T) T => value
func separate(value byte) byte => value
`);
    const resolver = new Resolver(project);
    const matches = definition(resolver, file, "matches");
    assert.equal(describe(matches).signature, "func matches(value int32) bool");
    assert.equal(definition(resolver, file, "x", 1), definition(resolver, file, "x"));
    for (const [use, param] of [[1, 0], [2, 0], [4, 3], [6, 5], [8, 7]]) {
        assert.equal(definition(resolver, file, "value", use), definition(resolver, file, "value", param));
    }
    assert.equal(definition(resolver, file, "T", 2), definition(resolver, file, "T"));
});

test("primitive, alias and source definitions follow the active SDK snapshots", async () => {
    const { project, file } = await open(`
func collect(text string, value byte, offset int32) Result<@owned bytes> {
    pending data := bytes.new()?
    data.append(value)?
    data.extend(text.trim_space().view())?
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
    const projection = definition(resolver, file, "view");
    assert.ok(projection.owner === definition(resolver, file, "string"));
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

test("borrowed SDK cursors expose the source methods and ordinal bindings", async () => {
    const { project, file } = await open(`
func show(text string) {
    for index, line in text.lines() {
        println(index, line.trim_space())
    }
    for field in text.fields() {
        println(field.trim_space())
    }
    for part in text.split(",") {
        println(part.trim_space())
    }
}
`);
    const resolver = new Resolver(project);
    const string = definition(resolver, file, "string");
    for (const [i, method] of ["lines", "fields", "split"].entries()) {
        assert.equal(definition(resolver, file, method).owner, string);
        assert.equal(definition(resolver, file, "trim_space", i).owner, string);
    }
    assert.equal(definition(resolver, file, "index", 1), definition(resolver, file, "index"));
});

test("flag methods resolve to shared source while Self keeps the actual receiver", async () => {
    const { project, file } = await open(`
from std.generics import BitFlags

bitflags Access {
    read, write
    @pure
    func readable() bool => this.has(read)
}
@pure
func any_left<F BitFlags>(set F, removed F) bool => set.without(removed).has_any(set)
@pure
func check(set Access) bool => set.without(Access.write).readable() && set.has_any(Access.read)
`);
    for (const resolver of [new Resolver(project), new Resolver(project, false)]) {
        const method = definition(resolver, file, "without");
        assert.ok(method === definition(resolver, file, "without", 1));
        assert.ok(method.owner === definition(resolver, file, "has").owner);
        assert.ok(method.owner === definition(resolver, file, "has_any").owner);
        assert.ok(method.owner === definition(resolver, file, "has_any", 1).owner);
        assert.ok(resolver.resolve(method.file, method.type) === method.owner);
        assert.ok(definition(resolver, file, "readable", 1) === definition(resolver, file, "readable"));
    }
});

test("console functions and repetition hooks navigate to their ATL bodies", async () => {
    const { project, file } = await open(`
func newline() => println()
struct Output {
    @each(between: comma, after: newline)
    func add(value string) => print(value)

    func comma() => print(",")
}
func main() => eprintln("done")
`);
    for (const resolver of [new Resolver(project), new Resolver(project, false)]) {
        const output = definition(resolver, file, "println").file;
        assert.ok(output.path.endsWith(join("io", "console.atl")));
        assert.equal(output, definition(resolver, file, "print").file);
        assert.equal(output, definition(resolver, file, "eprintln").file);
        assert.equal(definition(resolver, file, "comma"), definition(resolver, file, "comma", 1));
        assert.equal(definition(resolver, file, "newline"), definition(resolver, file, "newline", 1));
    }
});

test("oneof names and tags resolve to the same constraint for generic and concrete receivers", async () => {
    const { project, file } = await open(`
from std.generics import OneOf
oneof Message {
    Start
    Data(string)
}
@pure
func describe<T OneOf>(@borrow value T) string => value.variant_name()
@pure
func describe_message(value Message) string => value.variant_name()
@pure
func tag<T OneOf>(@borrow value T) usize => value.variant_tag()
@pure
func message_tag(value Message) usize => value.variant_tag()
`);
    for (const resolver of [new Resolver(project), new Resolver(project, false)]) {
        for (const name of ["variant_name", "variant_tag"]) {
            const method = definition(resolver, file, name);
            assert.equal(method.owner, definition(resolver, file, "OneOf", 1));
            assert.equal(method, definition(resolver, file, name, 1));
        }
    }
});

test("typed operations preserve the key family in method navigation", async () => {
    const { project, file } = await open(`
from std.generics import TypeKey, type_id, Integer
struct Packets {}
type Read = func() int32
@pure
func code<T Integer>() int32 => 42
func main() {
    key := TypeKey<Packets>.of<byte>()
    if read := key.resolve<Read>(code) {
        println(read(), key.id() == type_id<byte>())
    }
}
`);
    for (const resolver of [new Resolver(project), new Resolver(project, false)]) {
        const family = definition(resolver, file, "TypeKey", 1);
        for (const name of ["of", "id", "resolve"]) {
            assert.equal(definition(resolver, file, name).owner, family);
        }
        assert.equal(definition(resolver, file, "type_id", 1).file, family.file);
        assert.equal(definition(resolver, file, "code", 1), definition(resolver, file, "code"));
    }
});

test("global Error resolves to its library declaration and factories", async () => {
    const { project, file } = await open(`
@pure
func failure(@static label string) @owned Error => Error.literal(label)
@pure
func native_failure(code int32) @owned Error => Error.Native(code)
`);
    for (const resolver of [new Resolver(project), new Resolver(project, false)]) {
        const error = definition(resolver, file, "Error");
        assert.notEqual(error.file, project.builtinSource());
        assert.equal(error, definition(resolver, file, "Error", 1));
        assert.equal(error, definition(resolver, file, "literal").owner);
        assert.equal(error, definition(resolver, file, "Native").owner);
    }
});

test("integer methods share their declared contract and preserve Self", async () => {
    const { project, file } = await open(`
from std.generics import Integer, SignedInteger, UnsignedInteger

@pure
func scale<T SignedInteger>(x, y T) Result<T> => x.wrap_mul(y).try_add(x)
@pure
func add<T UnsignedInteger>(x, y T) Result<T> => x.try_add(y)
@pure
func apply(a, b byte) Result<byte> => a.wrap_mul(b).try_add(a)
@pure
func bits(x uint32) uint32 => x.wrap_mul(x).rotate_left(x).swap_bytes().leading_zeros()
@pure
func mask<T Integer>(x T) T => x.rotate_right(x).trailing_zeros()
@pure
func parse_number<T Integer>(text string) Result<T> => T.parse(text)
@pure
func parse_byte(text string) Result<byte> => byte.parse(text)
@pure
func from_int<T Integer>(x int32) Result<T> => T.try_from(T.wrap(x).swap_bytes())
@pure
func from_byte(x int32) Result<uint32> => uint32.try_from(byte.wrap(x).mul_high(5))
`);
    for (const resolver of [new Resolver(project), new Resolver(project, false)]) {
        const contract = definition(resolver, file, "Integer");
        for (const name of ["wrap_mul", "try_add"]) {
            const method = definition(resolver, file, name);
            assert.ok(method.owner === contract);
            assert.ok(describe(method).documentation);
            assert.ok(resolver.resolve(method.file, method.parameters[0].type) === contract);
            for (const occurrence of [1, 2]) {
                assert.ok(definition(resolver, file, name, occurrence) === method);
            }
        }
        for (const name of ["leading_zeros", "trailing_zeros", "rotate_left", "rotate_right", "swap_bytes"]) {
            const method = definition(resolver, file, name);
            assert.ok(method.owner === contract);
            assert.ok(describe(method).documentation);
        }
        for (const name of ["parse", "wrap", "try_from"]) {
            const method = definition(resolver, file, name);
            assert.ok(method.owner === contract);
            assert.equal(definition(resolver, file, name, 1), method);
        }
        assert.equal(definition(resolver, file, "swap_bytes", 1).owner, contract);
        assert.equal(definition(resolver, file, "mul_high").kind, "method");
    }
});

test("float methods and associated types resolve through the declared SDK interface", async () => {
    const { project, file } = await open(`
from std.generics import Float

@pure
func restore<T Float>(word T.Bits) T.Bits => T.from_bits(word).bits()

@pure
func read(value float32) float32.Bits => value.bits()
`);
    // There are no call sites from which to guess T.
    for (const resolver of [new Resolver(project), new Resolver(project, false)]) {
        const contract = definition(resolver, file, "Float");
        const narrow = definition(resolver, file, "float32");
        assert.equal(narrow.file, definition(resolver, project.builtinSource(), "float64").file);
        assert.notEqual(narrow.file, project.builtinSource());
        const associated = definition(resolver, file, "Bits");
        assert.equal(associated.owner, contract);
        assert.equal(definition(resolver, file, "Bits", 1), associated);
        assert.equal(describe(associated).signature, "type Bits UnsignedInteger");
        assert.equal(definition(resolver, file, "from_bits").owner, contract);
        assert.equal(definition(resolver, file, "bits").owner, contract);
        const factory = definition(resolver, file, "from_bits");
        assert.ok(resolver.resolve(factory.file, factory.type) === contract);
        assert.equal(definition(resolver, file, "Bits", 2).owner, narrow);
        assert.equal(definition(resolver, file, "bits", 1).owner, narrow);
    }
});

test("member aliases are substituted separately for each receiver", async () => {
    const { project, file } = await open(`
from std.generics import Any

struct Pixel {
    var color uint32
}
struct Label {
    var text string
}
struct Box<T Any> {
    type Item = T
    var value Item
}
interface Source {
    type Item Any
}
@pure
func item<C Source>(input C, value C.Item) C.Item {
    return value
}
func use(a Box<Pixel>, b Box<Label>) {
    println(a.value.color, b.value.text)
    println(item(a, a.value).color, item(b, b.value).text)
}
`);
    const resolver = new Resolver(project);
    for (const name of ["color", "text"]) {
        const field = definition(resolver, file, name);
        assert.equal(definition(resolver, file, name, 1), field);
        assert.equal(definition(resolver, file, name, 2), field);
    }
});

test("generic methods keep receiver, explicit and inferred arguments separate", async () => {
    const { project, file } = await open(`
from std.generics import Any

struct Pixel {
    var color uint32
}
struct Label {
    var font uint32
}
struct Pair<A Any, B Any> {
    var first A
    var second B
}
struct Box<T Any> {
    var value T

    @pure
    func combine<K Any, U Any>(key K, other U) Pair<T, U> => Pair<T, U>{first: this.value, second: other}
}
func use(a Box<Pixel>, b Box<Label>) {
    x := a.combine<uint8>(1, b.value)
    y := b.combine(2, a.value)
    println(x.first.color, x.second.font, y.first.font, y.second.color)
}
`);
    const resolver = new Resolver(project);
    for (const name of ["color", "font", "combine"]) {
        const target = definition(resolver, file, name);
        assert.equal(definition(resolver, file, name, 1), target);
        assert.equal(definition(resolver, file, name, 2), target);
    }
});

test("forward bounds and contract alternatives resolve without call sites", async () => {
    const { project, file } = await open(`
from std.contracts import always
from std.generics import Plain

interface Source {
    type Item Plain
    func read() Item
}
interface Sink {
    type Item Plain
    func write(item Item)
}
type Stream = Source | Sink
type Duplex = Source & Sink

@always(V is C.Item && C is Source)
func item<V Plain, C Plain>(value V) C.Item {
    return value
}
func copy<C Duplex>(input C, @borrow_mut out C) {
    out.write(input.read())
}
func test<U C.Item, C Stream>(value U, stream C) {
    stream.read()
}
struct Wrapper<T Plain, W Plain, const CAP usize> {
    @always(T is Source)
    @always(W is T.Item)
    func use(value T, item T.Item) T.Item {
        value.read()
        CAP.leading_zeros()
        return item
    }
    func other(value T) {
        value.read()
        var missing T.Item
    }
}
func partial<A B.Word, B A.Word>(value A) {
    value.unfinished
}
@always(A is B.Word && B is A.Word)
func partial_condition<A Plain, B Plain>(value A) {
    value.unfinished
}
`);
    const resolver = new Resolver(project);
    const source = definition(resolver, file, "Source");
    const [always, result, forward, guard, input, output, other] = file.occurrences.get("Item").filter(i => file.text(i - 1) === ".");
    assert.equal(resolver.resolve(file, always)?.owner, source);
    assert.equal(resolver.resolve(file, result)?.owner, source);
    const shared = resolver.resolveAll(file, forward);
    assert.equal(shared.length, 2);
    for (const index of [guard, input, output]) {
        assert.equal(resolver.resolve(file, index)?.owner, source);
    }
    assert.equal(resolver.resolve(file, other), undefined);
    assert.equal(definition(resolver, file, "write", 1), definition(resolver, file, "write"));
    assert.equal(definition(resolver, file, "read", 1), definition(resolver, file, "read"));
    const reads = file.occurrences.get("read");
    assert.equal(resolver.resolve(file, reads[2]), undefined);
    assert.equal(resolver.resolve(file, reads[3])?.owner, source);
    assert.equal(resolver.resolve(file, reads[4]), undefined);
    assert.equal(describe(definition(resolver, file, "CAP", 1)).signature, "const CAP usize");
    const count = definition(resolver, file, "leading_zeros");
    assert.equal(count.owner.file.text(count.owner.index), "Integer");
    assert.ok(project.inStdlib(count.file));
    for (const index of file.occurrences.get("unfinished")) {
        assert.equal(resolver.resolve(file, index), undefined);
    }
});
