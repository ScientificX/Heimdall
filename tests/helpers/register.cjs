"use strict";

const Module = require("node:module");
const path = require("node:path");

const compiledSrcRoot = path.resolve(__dirname, "..", "..", ".test-dist", "src");
const origResolveFilename = Module._resolveFilename;

Module._resolveFilename = function resolveWithAtAlias(request, parent, isMain, options) {
  if (typeof request === "string" && request.startsWith("@/")) {
    const mapped = path.join(compiledSrcRoot, request.slice(2));
    return origResolveFilename.call(this, mapped, parent, isMain, options);
  }
  return origResolveFilename.call(this, request, parent, isMain, options);
};
