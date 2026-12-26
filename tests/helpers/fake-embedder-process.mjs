// Stands in for dist/embedder/process.js: answers with its own pid as the vector.
import { existsSync, writeFileSync } from "node:fs";

const answer = (id, texts) => process.send({ id, vectors: texts.map(() => new Float32Array([process.pid])) });

process.on("message", ({ id, preset, texts }) => {
  // "<word>:<file>" goes wrong only the first time, "<word>" every time
  const goesWrong = (word) =>
    texts.some((text) => {
      const [name, file] = text.split(/:(.*)/s);
      if (name !== word || (file && existsSync(file))) return false;
      if (file) writeFileSync(file, "");
      return true;
    });
  if (goesWrong("crash")) process.exit(3);
  if (goesWrong("hang")) return;
  if (texts.includes("fail")) return process.send({ id, error: "no model" });
  if (texts.includes("slow") || preset === "slow-to-load") return setTimeout(answer, 400, id, texts);
  texts.forEach((_, i) => process.send({ id, done: i + 1 }));
  answer(id, texts);
});
process.on("disconnect", () => process.exit());
