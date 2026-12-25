import type { DocumentSymbol, SymbolInformation } from "vscode";

type DocumentSymbolEntry = DocumentSymbol | SymbolInformation;

// Values follow the zero-based vscode.SymbolKind enum.
const symbolKindNames = [
  "file",
  "module",
  "namespace",
  "package",
  "class",
  "method",
  "property",
  "field",
  "constructor",
  "enum",
  "interface",
  "function",
  "variable",
  "constant",
  "string",
  "number",
  "boolean",
  "array",
  "object",
  "key",
  "null",
  "enummember",
  "struct",
  "event",
  "operator",
  "typeparameter",
];

export function filterDocumentSymbols(
  symbols: DocumentSymbolEntry[] | null | undefined,
  includeKinds: readonly string[],
): DocumentSymbolEntry[] | null | undefined {
  if (!symbols || includeKinds.length === 0) {
    return symbols;
  }

  const includedKinds = new Set(includeKinds.map((kind) => kind.toLowerCase()));
  const filtered: DocumentSymbolEntry[] = [];

  for (const symbol of symbols) {
    if ("location" in symbol) {
      if (isIncludedKind(symbol.kind, includedKinds)) {
        filtered.push(symbol);
      }
    } else {
      filtered.push(...filterDocumentSymbol(symbol, includedKinds));
    }
  }

  return filtered;
}

function filterDocumentSymbol(
  symbol: DocumentSymbol,
  includedKinds: ReadonlySet<string>,
): DocumentSymbol[] {
  const children: DocumentSymbol[] = [];
  for (const child of symbol.children ?? []) {
    children.push(...filterDocumentSymbol(child, includedKinds));
  }

  if (isIncludedKind(symbol.kind, includedKinds)) {
    return [
      symbol.children === undefined ? symbol : { ...symbol, children },
    ];
  }

  return children;
}

function isIncludedKind(
  kind: number,
  includedKinds: ReadonlySet<string>,
): boolean {
  const kindName = symbolKindNames[kind];
  return kindName !== undefined && includedKinds.has(kindName);
}
