enhancements of metals extension vscode

able to filter document symbols with lsp middleware, so that users are not overwhelmed with unnecessary symbols
- design configuration options so users can customize which symbols are displayed, like includeDocSymbols=["class", "method", "variable"]
- Implement a middleware function to intercept and filter document symbols before they are displayed in the editor
- just plan first, don't code yet
- implement in a new file, for example `docSymbolFilter.ts`. initially, just create a simple test.