import assert from "node:assert/strict";
import { test } from "node:test";
import { matchTokens, nameMatch, tokenOverlap } from "./match.mjs";

test("ASCII text keeps its words: three characters or more, no stopwords", () => {
  assert.deepEqual([...matchTokens("The big_red-Car v2 of 2026")], ["big", "red", "car", "2026"]);
});

test("words in other scripts count, two characters being enough in Korean, Japanese and Chinese", () => {
  assert.deepEqual([...matchTokens("회사 로고, 밤")], ["회사", "로고"]);
  assert.deepEqual([...matchTokens("拍手 キー дождь по")], ["拍手", "キー", "дождь"]);
  assert.deepEqual([...matchTokens("sfx빗소리02")], ["sfx", "빗소리"]);
});

test("a decomposed file name matches a composed intent", () => {
  assert.equal(tokenOverlap("빗소리 café", "빗소리 café".normalize("NFD")), 2);
});

test("a name that shares only part of a Korean intent is a low-confidence match", () => {
  const match = nameMatch("파란 로고", "회사 로고");
  assert.deepEqual(match.matched_words, ["로고"]);
  assert.equal(match.intent_words, 2);
  assert.equal(match.low_confidence, true);
});
