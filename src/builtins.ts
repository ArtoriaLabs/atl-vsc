// Artoria (ATL) - Copyright (c) 2026 ArtoriaLabs
// SPDX-License-Identifier: MIT

import { join } from "node:path";
import { Project } from "./project";
import { Site } from "./source";

// Intrinsics have no declaration in the standard library. Link to the
// compiler's dispatch for each one when editing the toolchain itself.
export class Intrinsic {
    constructor(readonly name: string, readonly kind: string, readonly handler: string) {}

    definition(project: Project): Site | undefined {
        const root = project.compiler();
        const file = root && project.file(join(root, this.handler + ".atl"));
        if (file) {
            const index = file.tokens.findIndex(t => t.text === '"' + this.name + '"');
            if (index >= 0) {
                return { file, index, kind: this.kind };
            }
        }
    }
}

const symbols = new Map<string, Intrinsic>();

function register(owner: string, kind: string, handler: string, names: string): void {
    for (const name of names.split(/\s+/)) {
        symbols.set(owner + name, new Intrinsic(name, kind, handler));
    }
}

const dispatch = "lower/call/dispatch";
const collection = "lower/collections/operations";
const members = "lower/value/members";
const numbers = "lower/builtin/integers";
const shared = "lower/builtin/shared";

register("", "type", "types/model", "void bool int8 int16 int32 int64 uint8 uint16 uint32 uint64 float32 float64 string Decimal Error Socket Arena ReprWriter Shared Tracked Weak ReadAccess WriteAccess");
register("", "type", "types/resolve", "List Result FrozenMap");
register("", "type", "types/declare", "Thread");
register("", "namespace", dispatch, "raw math hash os");
register("", "function", dispatch, "move len println print eprintln assert");
register("", "function", "lower/collections/iteration", "zip");
register("is.", "type", "lower/flow/statements", "plain shared owned");
register("operator.", "constant", "syntax/attributes", "div index set len");
register("synchronized.", "constant", "syntax/attributes", "readers");
register("attribute.", "property", "lower/attributes/definitions", "usage signature owner kinds values");
register("accepts.", "property", "lower/attributes/constraints", "kinds when repeated nullable element exact");
register("conflicts.", "property", "lower/attributes/constraints", "with");
register("range.", "property", "lower/attributes/definitions", "min max");
register("exclude_range.", "property", "lower/attributes/definitions", "min max");
register("unique.", "property", "lower/attributes/definitions", "group");
register("deep_unique.", "property", "lower/attributes/definitions", "group through");
register("", "function", "syntax/expressions", "checked unchecked likely unlikely");
register("@", "decorator", "syntax/attributes", `default iter synchronized no_copy operator from_err allocator private inline no_heap pure cold depends
    retains test bench extern export static const readonly on_error immutable borrow owned borrow_mut`);
register("#", "macro", "syntax/directives", "RELEASE DEBUG TEST BENCH HEAP_STATS");
register("#", "macro", "target/platform", "WINDOWS LINUX MACOS ANDROID FREEBSD FREESTANDING UNIX AMD64 SSE2 ARM64");
register("#", "macro", "target/platform", "windows linux macos android freebsd freestanding");

register("raw.", "function", "lower/builtin/memory", "attribute pause callback invoke_result invoke size address data compare_mask borrow load lend lend_mut put_text take_text store view");
register("math.", "function", dispatch, "abs sqrt sin cos tan floor ceil round log exp");
register("hash.", "function", "lower/builtin/system", "table sha256 blake3 sha256_bytes blake3_bytes");
register("os.", "function", "lower/builtin/system", `build_id dial_tcp dial_udp unique_id monotonic_ns unix_ns sleep_ns heap_requests heap_bytes parallelism
    run_command is_file read_into read_text absolute list_files list_dirs arg_count arg program_path temp_file temp_file_in
    env remove mkdir make_executable write_text rename`);

register("integer.", "method", dispatch, "wrap try_from parse");
register("integer.", "method", numbers, `leading_zeros trailing_zeros swap_bytes rotate_left rotate_right wrap_add wrap_sub wrap_mul try_add
    try_sub mul_fold try_mul_mod try_mul try_div try_mod`);
register("float.", "method", dispatch, "parse bits from_bits");
register("Decimal.", "method", dispatch, "try_add try_sub try_mul try_div");
register("sequence.", "method", collection, `set slice insert append append_reserved reserve extend truncate resize remove swap_remove swap
    match_mask high_mask take len clone view view_mut text bytes prefix drop take_string pop clear`);
register("sequence.", "method", dispatch, "get write_le append_le read_le");
register("sequence.", "property", members, "len capacity");
register("string.", "method", "lower/builtin/text", "starts_with ends_with index_byte index_of contains split fields lines repeat trim_space");
register("FrozenMap.", "method", "lower/frozen/lookup", "keys values len get find contains");
register("bitflags.", "method", "lower/builtin/flags", "has has_any without");
register("Result.", "enumMember", "lower/value/results", "Success Err");
register("Result.", "method", "lower/value/results", "print_trace on_error ignore_error return_err");
register("Result.", "property", members, "value error");
register("Error.", "method", "lower/builtin/errors", "box Common Native literal wrap has_cause");
register("Error.", "method", dispatch, "get");
register("ReprWriter.", "method", dispatch, "write");
register("Arena.", "property", members, "used capacity");
register("Arena.", "method", dispatch, "reset");
register("Socket.", "method", "lower/builtin/sockets", "send receive");
register("Thread.", "method", dispatch, "start");
register("Thread.", "method", "lower/builtin/threads", "join join_discard");
register("handle.", "method", shared, "adopt release destroy retain exists value weak read write");
register("object.", "method", dispatch, "new destroy");
register("RecordView.", "method", "lower/collections/iteration", "fields");
register("MutableRecordView.", "method", "lower/collections/iteration", "fields");
register("FieldView.", "property", members, "attribute");
register("MutableFieldView.", "property", members, "attribute");
register("entry.", "property", "lower/attributes/catalogs", "attribute function record");

export function builtin(name: string): Intrinsic | undefined {
    return symbols.get(name);
}

export function builtinMember(type: string, name: string): Intrinsic | undefined {
    let group = type;
    if (/^u?int\d+$/.test(type)) {
        group = "integer";
    } else if (/^float\d+$/.test(type)) {
        group = "float";
    } else if (["List", "string", "array"].includes(type)) {
        group = "sequence";
    } else if (["Shared", "Tracked", "Weak", "ReadAccess", "WriteAccess"].includes(type)) {
        group = "handle";
    }
    return symbols.get(type + "." + name) ?? symbols.get(group + "." + name) ?? symbols.get("object." + name);
}
