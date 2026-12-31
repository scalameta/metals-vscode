import * as assert from "assert";
import { Uri } from "vscode";
import { ExecuteCommandParams } from "vscode-languageclient";
import { LanguageClient } from "vscode-languageclient/node";
import { translateJarToJarFs } from "../../../jarFileSystemProvider";
import {
  decodeAndShowFile,
  MetalsFileProvider,
  toMetalsDecodeUri,
} from "../../../metalsContentProvider";

suite("Metals decode URIs", () => {
  const jarRoot = "jar:file:///home/user/decode-test.jar!/";

  function jarFs(internalPath: string): Uri {
    const original = `${jarRoot}${internalPath}`;
    return translateJarToJarFs(Uri.parse(original), original);
  }

  test("translates class files in jar-fs", () => {
    assert.strictEqual(
      toMetalsDecodeUri(jarFs("com/example/Foo.class"), "cfr").toString(true),
      `metalsDecode:${jarRoot}com/example/Foo.class.cfr`,
    );
  });

  test("matches the URI used for the plain jar scheme", () => {
    const original =
      "jar:file:///home/user/My%20Libraries/decode-test.jar!/com/example/Foo.class";
    const uri = Uri.parse(original);

    assert.strictEqual(
      toMetalsDecodeUri(translateJarToJarFs(uri, original), "javap").toString(),
      toMetalsDecodeUri(uri, "javap").toString(),
    );
  });

  test("keeps file URIs", () => {
    assert.strictEqual(
      toMetalsDecodeUri(
        Uri.parse("file:///home/user/Foo.class"),
        "javap",
      ).toString(true),
      "metalsDecode:file:///home/user/Foo.class.javap",
    );
  });

  test("sends a jar URI when choosing a class for a jar-fs source", async () => {
    const requests: ExecuteCommandParams[] = [];
    const client = {
      sendRequest: async (_type: unknown, params: ExecuteCommandParams) => {
        requests.push(params);
        return {}; // no class chosen, so nothing gets opened
      },
    } as unknown as LanguageClient;

    await decodeAndShowFile(
      client,
      new MetalsFileProvider(client),
      jarFs("com/example/Foo.scala"),
      "cfr",
    );

    assert.deepStrictEqual(requests, [
      {
        command: "metals.choose-class",
        arguments: [
          {
            textDocument: { uri: `${jarRoot}com/example/Foo.scala` },
            kind: "class",
          },
        ],
      },
    ]);
  });
});
