import { module, test } from "qunit";
import periodHeadings from "discourse/plugins/discourse-maps/discourse/lib/discourse-maps-period-headings";

module("Discourse Maps | Unit | period headings", function () {
  test("opens each group at its first topic", function (assert) {
    const headings = periodHeadings([
      { id: 1, past: false },
      { id: 2, past: false },
      { id: 3, past: true },
      { id: 4, past: true },
    ]);

    assert.deepEqual(headings, { currentId: 1, pastId: 3 });
  });

  test("has no headings when every topic is in one group", function (assert) {
    assert.strictEqual(
      periodHeadings([
        { id: 1, past: false },
        { id: 2, past: false },
      ]),
      null,
      "only ongoing and upcoming"
    );
    assert.strictEqual(
      periodHeadings([{ id: 1, past: true }]),
      null,
      "only past"
    );
    assert.strictEqual(periodHeadings([]), null, "empty list");
  });

  test("ignores topics without a period", function (assert) {
    assert.strictEqual(
      periodHeadings([
        { id: 1, past: true },
        { id: 2, past: null },
      ]),
      null
    );
  });
});
