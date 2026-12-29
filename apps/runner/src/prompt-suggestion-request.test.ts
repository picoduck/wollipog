import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePromptSuggestionAnswer, PROMPT_SUGGESTION_PROMPT } from "./prompt-suggestion-request.js";

test("the prompt says who asks, where the text goes, whose voice to use, and what to return (#5539)", () => {
  for (const part of [/from the app .*not from the person/, /empty message box/, /not sent for them/, /own voice and language/,
    /work already produced/, /do not use any tools/, /\{"suggestion": string \| null\}/, /null when nothing/]) {
    assert.match(PROMPT_SUGGESTION_PROMPT, part);
  }
});

test("an answer is the JSON alone or in one code fence, and holds one line that can be offered (#5539)", () => {
  const json = '{"suggestion":" Run the tests "}';
  for (const answer of [json, `\n${json}\n`, `\`\`\`json\n${json}\n\`\`\``, `\`\`\`\n${json}\n\`\`\``, `\`\`\`JSON\r\n${json}\r\n\`\`\``,
    '{\n  "suggestion": "Run the tests"\n}']) {
    assert.equal(parsePromptSuggestionAnswer(answer), "Run the tests", answer);
  }
  assert.equal(parsePromptSuggestionAnswer('{"suggestion":"Ejecuta `pnpm test` 🙂"}'), "Ejecuta `pnpm test` 🙂");
  for (const answer of [null, "", "Run the tests", '"Run the tests"', "null", "[]", "{}", '{"suggestion":null}', '{"suggestion":""}',
    '{"suggestion":3}', '{"suggestion":"a\\nb"}', JSON.stringify({ suggestion: "x".repeat(241) }), `Here it is: ${json}`,
    `${json}\n${json}`, `\`\`\`json\n${json}`, '{"suggestion":"cut']) {
    assert.equal(parsePromptSuggestionAnswer(answer), null, String(answer));
  }
});
