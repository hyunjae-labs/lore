// Stands in for dist/embedder/process.js: answers with its own pid as the vector.
process.on("message", ({ id, texts }) => {
  if (texts.includes("crash")) process.exit(3);
  if (texts.includes("fail")) return process.send({ id, error: "no model" });
  if (texts.includes("slow")) {
    setTimeout(() => process.send({ id, vectors: [new Float32Array([process.pid])] }), 400);
    return;
  }
  texts.forEach((_, i) => process.send({ id, done: i + 1 }));
  process.send({ id, vectors: texts.map(() => new Float32Array([process.pid])) });
});
process.on("disconnect", () => process.exit());
