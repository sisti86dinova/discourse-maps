/**
 * Where the /mappa list opens its "ongoing and upcoming" and "past" groups,
 * for topics the server already ordered with the upcoming_first order and
 * flagged with `past` (computed with the server's own "today").
 *
 * @param {Array<{id: number, past: ?boolean}>} topics - In list order.
 * @returns {?{currentId: number, pastId: number}} The first topic of each
 *   group, or null when the topics don't fall in both groups.
 */
export default function periodHeadings(topics) {
  const firstCurrent = topics.find((topic) => topic.past === false);
  const firstPast = topics.find((topic) => topic.past === true);

  if (!firstCurrent || !firstPast) {
    return null;
  }

  return { currentId: firstCurrent.id, pastId: firstPast.id };
}
