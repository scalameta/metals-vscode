import { workspace } from "vscode";
import type { LanguageClientOptions } from "vscode-languageclient/node";
import { filterDocumentSymbols } from "./docSymbolFilter";

type LspMiddleware = NonNullable<LanguageClientOptions["middleware"]>;
type HoverMiddleware = NonNullable<LspMiddleware["provideHover"]>;

export function createLspMiddleware(
  provideHover: HoverMiddleware,
): LspMiddleware {
  return {
    provideHover,
    provideDocumentSymbols: (document, token, next) =>
      Promise.resolve(next(document, token)).then((symbols) =>
        filterDocumentSymbols(
          symbols,
          workspace
            .getConfiguration("metals")
            .get<string[]>("includeDocSymbols", []),
        ),
      ),
  };
}
