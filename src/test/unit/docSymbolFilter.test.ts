import * as assert from "assert";
import { filterDocumentSymbols } from "../../docSymbolFilter";
import type { DocumentSymbol } from "vscode";

describe("filterDocumentSymbols", () => {
  it("keeps included nested symbols when their parent kind is excluded", () => {
    const method: DocumentSymbol = {
      name: "method",
      detail: "",
      kind: 5,
      range: {
        start: { line: 1, character: 0 },
        end: { line: 1, character: 10 },
      },
      selectionRange: {
        start: { line: 1, character: 4 },
        end: { line: 1, character: 10 },
      },
    };
    const classSymbol: DocumentSymbol = {
      name: "Example",
      detail: "",
      kind: 4,
      range: {
        start: { line: 0, character: 0 },
        end: { line: 2, character: 1 },
      },
      selectionRange: {
        start: { line: 0, character: 6 },
        end: { line: 0, character: 13 },
      },
      children: [method],
    };

    const result = filterDocumentSymbols([classSymbol], ["method"]);

    assert.deepStrictEqual(result, [method]);
  });
});
