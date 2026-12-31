import { describe, expect, it } from "vitest";
import { excerpt } from "../src/tools/excerpt.js";

const words = (weights: Record<string, number>) => new Map(Object.entries(weights));

describe("excerpt", () => {
  it("leaves a short passage whole, in one line", () => {
    expect(excerpt("User: hi\n\nAssistant:  hello\nthere", words({ hello: 1 }), 450)).toBe("User: hi Assistant: hello there");
  });

  it("shows where the rare words stand, not where the common ones do", () => {
    const text = `${"the plan and the plan ".repeat(40)}then hugepages went to 2MB ${"and more text ".repeat(60)}`;
    const part = excerpt(text, words({ plan: 0.5, hugepages: 6 }), 200);
    expect(part).toContain("hugepages went to 2MB");
    expect(part.startsWith("…")).toBe(true);
    expect(part.endsWith("…")).toBe(true);
    expect(part.length).toBeLessThanOrEqual(202);
  });

  it("starts with what the user had asked when it is cut out of the answer", () => {
    const text = `User: old question\n\nAssistant: old answer\n\nUser: why did the export stop?\n\nAssistant: ${"I looked at the logs. ".repeat(40)}The pool was empty at 03:10.`;
    const part = excerpt(text, words({ pool: 5 }), 200);
    expect(part.startsWith("User: why did the export stop? → …")).toBe(true);
    expect(part).toContain("The pool was empty");
  });

  it("cuts a long question", () => {
    const text = `User: ${"long ".repeat(50)}\n\nAssistant: ${"word ".repeat(200)}pool`;
    expect(excerpt(text, words({ pool: 5 }), 200)).toMatch(/^User: (?:long ){23}long… → …/);
  });

  it("begins at the start when no word stands in the passage", () => {
    expect(excerpt(`Start of it ${"x ".repeat(400)}`, words({ absent: 3 }), 100)).toMatch(/^Start of it x/);
  });

  it("does not take a word inside another for a hit", () => {
    const text = `decline ${"filler ".repeat(100)}the cli tool`;
    expect(excerpt(text, words({ cli: 4 }), 100)).toContain("the cli tool");
  });

  it("does not cut an emoji, or a letter from its marks", () => {
    const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    for (let shift = 0; shift < 4; shift++) {
      const text = `User: ${"x".repeat(shift)}${"🔥".repeat(200)}\n\nAssistant: ${"y".repeat(shift)}${"🔥".repeat(400)} pool ${"🔥".repeat(400)}`;
      expect(excerpt(text, words({ pool: 5 }), 201)).not.toMatch(lone);
    }
    const thai = excerpt(`${"ที่".repeat(200)}`, words({}), 100);
    expect(thai).toBe(`${"ที่".repeat(33)}…`);
  });

  it("finds its place behind letters that change their length", () => {
    const text = `User: ${"ำ".repeat(300)}\n\nAssistant: ok\n\nUser: which size?\n\nAssistant: ${"filler ".repeat(60)}hugepages of 2MB`;
    const part = excerpt(text, words({ hugepages: 5 }), 100);
    expect(part).toContain("hugepages of 2MB");
    expect(part.startsWith("User: which size? → …")).toBe(true);
  });

  it.each([
    ["ＡＰＩ", "api"],
    ["ｶﾞｲﾄﾞ", "ガイド"],
    ["สำรอง", "สํารอง"], // the index has the vowel in two parts
    ["ㅋㅋㅋ", "ㅋㅋㅋ".normalize("NFKC")],
    ["Réunion", "reunion"],
    ["reunion", "réunion"],
    ["chunk-index", "chunk_index"],
    ["ﬁle", "file"],
  ])("finds %s by %s", (written, word) => {
    const text = `${"é ำ x ".repeat(100)}${written} here ${"é ำ x ".repeat(100)}`;
    const part = excerpt(text, words({ [word]: 3 }), 100);
    expect(part).toContain(`${written} here`);
    expect(part.indexOf(written)).toBeLessThan(40);
  });

  it("uses its whole length when the words stand at the end", () => {
    const part = excerpt(`${"filler ".repeat(100)}hugepages`, words({ hugepages: 3 }), 200);
    expect(part.endsWith("hugepages")).toBe(true);
    expect(part.length).toBeGreaterThan(190);
  });

  it("does not repeat a question that it shows anyway", () => {
    const text = `${"before ".repeat(100)}\n\nUser: why did the export stop?\n\nAssistant: The pool was empty. ${"after ".repeat(100)}`;
    expect(excerpt(text, words({ pool: 5 }), 300)).toMatch(/^….*User: why did the export stop\? Assistant: The pool/);
  });

  it("does not spend its length on blanks", () => {
    const code = `${" ".repeat(500)}if (ready) {\n${" ".repeat(400)}start();\n${" ".repeat(300)}}\n${"after ".repeat(100)}`;
    expect(excerpt(code, words({}), 100)).toMatch(/^if \(ready\) \{ start\(\); \} after .{60,}…$/);
  });

  it("takes the first of equal places in a very long passage", () => {
    const text = `${"error in the log. ".repeat(20000)}`;
    const started = performance.now();
    expect(excerpt(text, words({ error: 1, log: 1 }), 100)).toMatch(/^error in the log\./);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("finds words in text without spaces, also when it is stored in parts of letters", () => {
    const text = `${"다른 이야기 ".repeat(80)}초기설정을 바꿨습니다`.normalize("NFD");
    expect(excerpt(text, words({ 설정: 4 }), 100)).toContain("초기설정을 바꿨습니다");
  });
});
