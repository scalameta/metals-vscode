import { calcServerDependency } from "../../fetchMetals";
import { assert } from "chai";

describe("fetchMetals", () => {
  describe("calcServerDependency", () => {
    function expectedDep(binaryVersion: string, serverVersion: string): string {
      return `org.scalameta:metals_${binaryVersion}:${serverVersion}`;
    }
    it("should download from appropriate binaryVersion", () => {
      assert.strictEqual(
        calcServerDependency("0.11.1"),
        expectedDep("2.12", "0.11.1"),
      );
      assert.strictEqual(
        calcServerDependency("0.11.2"),
        expectedDep("2.12", "0.11.2"),
      );
      assert.strictEqual(
        calcServerDependency("0.11.2-SNAPSHOT"),
        expectedDep("2.13", "0.11.2-SNAPSHOT"),
      );
      assert.strictEqual(
        calcServerDependency("0.11.2-RC1"),
        expectedDep("2.12", "0.11.2-RC1"),
      );
      assert.strictEqual(
        calcServerDependency("0.11.3"),
        expectedDep("2.13", "0.11.3"),
      );
      assert.strictEqual(
        calcServerDependency("0.11.3-SNAPSHOT"),
        expectedDep("2.13", "0.11.3-SNAPSHOT"),
      );
      assert.strictEqual(
        calcServerDependency("0.11.3-RC1"),
        expectedDep("2.13", "0.11.3-RC1"),
      );
      assert.strictEqual(
        calcServerDependency("0.11.2+32-536ff4b1-SNAPSHOT"),
        expectedDep("2.13", "0.11.2+32-536ff4b1-SNAPSHOT"),
      );
      const customVersion = "com.acme:metals_1.2.3:3.2.1-foobar";
      assert.strictEqual(calcServerDependency(customVersion), customVersion);
    });

    function assertBinaryVersion(serverVersion: string, binaryVersion: string) {
      assert.strictEqual(
        calcServerDependency(serverVersion),
        expectedDep(binaryVersion, serverVersion),
      );
    }

    it("should use Scala 2.13 for 1.x versions", () => {
      assertBinaryVersion("1.0.0", "2.13");
      assertBinaryVersion("1.6.4", "2.13");
      assertBinaryVersion("1.6.4+10-536ff4b1-SNAPSHOT", "2.13");
    });

    it("should use Scala 2.13 for 2.0.0 pre-releases up to RC1", () => {
      assertBinaryVersion("2.0.0-M1", "2.13");
      assertBinaryVersion("2.0.0-RC1", "2.13");
    });

    it("should use Scala 3 for versions after 2.0.0-RC1", () => {
      assertBinaryVersion("2.0.0-RC2", "3");
      assertBinaryVersion("2.0.0", "3");
      assertBinaryVersion("2.0.1", "3");
      assertBinaryVersion("2.1.0-RC1", "3");
      assertBinaryVersion("3.0.0", "3");
    });

    it("should use Scala 3 for 2.0.0 snapshots", () => {
      assertBinaryVersion("2.0.0-SNAPSHOT", "3");
      assertBinaryVersion("2.0.0+32-536ff4b1-SNAPSHOT", "3");
      assertBinaryVersion("2.0.1+5-536ff4b1-SNAPSHOT", "3");
    });
  });
});
