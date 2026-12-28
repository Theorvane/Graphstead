import assert from "node:assert/strict";
import test from "node:test";
import {
	collapseEqualRuns,
	detectTextMarkers,
	diffLines,
	stripLineEol,
	tokenizeLines,
} from "../frontend/domain/line-diff.ts";

function roundtrip(a, b) {
	const result = diffLines(a, b);
	for (const [side, input, omitted] of [
		["oldLine", a, "add"],
		["newLine", b, "remove"],
	]) {
		const tokens = tokenizeLines(input);
		let index = 0;
		for (const row of result.rows) {
			if (row.kind === omitted) assert.equal(row[side], null);
			else {
				assert.equal(row.text, tokens[index]);
				assert.equal(row[side], ++index);
			}
		}
		assert.equal(index, tokens.length);
		assert.equal(tokens.join(""), input);
	}
	return result;
}

for (const [name, a, b, kinds] of [
	["empty", "", "", ""],
	["identical", "a\nb", "a\nb", "equal equal"],
	["insert", "a\nc", "a\nb\nc", "equal add equal"],
	["delete", "a\nb\nc", "a\nc", "equal remove equal"],
	["replace", "a", "b", "remove add"],
	["tie", "a\nb\n", "b\na\n", "remove equal add"],
	["CRLF", "a\r\n", "a\n", "remove add"],
	["EOF", "x\n", "x", "remove add"],
	["BOM", "\ufeffa", "a", "remove add"],
	["emoji and Hangul", "🙂\n가", "🙂\n가", "equal remove add"],
	[
		"fenced HTML",
		"~~~\n<script>\n~~~",
		"~~~\n<img>\n~~~",
		"equal remove add equal",
	],
])
	test(name, () =>
		assert.equal(
			roundtrip(a, b)
				.rows.map((r) => r.kind)
				.join(" "),
			kinds,
		),
	);

test("markers preserve mixed endings", () => {
	const value = "\ufeff\r\n\rX\nY";
	assert.deepEqual(detectTextMarkers(value), {
		bom: true,
		crlf: true,
		cr: true,
		lf: true,
		noFinalEol: true,
	});
	assert.deepEqual(
		tokenizeLines(value).map((t) => stripLineEol(t).eol),
		["\r\n", "\r", "\n", ""],
	);
});
test("fallback above 1M cells retains context", () => {
	for (const n of [999, 1000]) {
		const result = roundtrip(
			"x\n" + "a\n".repeat(n) + "end",
			"x\n" + "b\n".repeat(n) + "end",
		);
		assert.equal(result.simplified, n === 1000);
		assert.equal(result.rows.length, n * 2 + 2);
	}
});
test("collapse and expand unchanged lines", () => {
	const s = "same\n".repeat(16);
	const { rows } = roundtrip("a\n" + s + "b", "b\n" + s + "c");
	const hidden = collapseEqualRuns(rows, new Set()).find(
		(c) => c.type === "collapsed",
	);
	assert.equal(hidden.count, 12);
	assert.deepEqual(
		collapseEqualRuns(rows, new Set([hidden.start])).map((c) => c.row),
		rows,
	);
});
