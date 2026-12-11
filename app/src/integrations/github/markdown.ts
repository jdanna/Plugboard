/** Board values that go into GitHub Markdown (github-integration-plan.md section 4.13). A step renders its template with
 *  `escape: escapeValue`, so only the values from the board are escaped: the template's own text stays as written, and
 *  a template author can still mention a team or link an issue on purpose.
 *
 *  What it stops, with a zero-width space (U+200B) after the sign, which keeps how the text reads (Dependabot does the
 *  same for the names in its release notes):
 *  - mentions: `@name` and `@org/team` (each would notify people, a team notifies all of its members);
 *  - issue references: `#123`, `owner/repo#123` and `GH-123`. Each links an issue and adds an entry to that issue's
 *    timeline. In a pull request's description, `fixes #123` would also close the issue at the merge.
 *  - entities that GitHub decodes into those signs (`&#64;`, `&#x40;`, `&#35;`, `&commat;`, `&num;`): a zero-width space
 *    after the `&` breaks every entity, so the value shows as typed;
 *  - the address of an issue or a pull request on github.com (`https://github.com/o/r/issues/5`): it would add an entry
 *    to the issue's timeline. A zero-width space before the number keeps the text; GitHub then links the address
 *    without the number, which is no issue.
 *  A sign counts after any character that is not a letter, a digit or `_` (also after `@`, `` ` `` and `#`): code
 *  spans are not exempt, because an unclosed backtick is no code span.
 *  What it keeps: an email address (`joe@example.com` is no mention), a `#` not followed by a digit (`#hashtag`, a
 *  Markdown heading), an `&` that starts no entity (`AT&T`), and all other Markdown, which reads as the value's author
 *  wrote it. It is idempotent. */

const ZWSP = "\u200B";
/** `&` that starts a character reference: `&#…` or `&name;`. */
const ENTITY = /&(?=#|[A-Za-z][A-Za-z0-9]{1,31};)/g;
/** `@` at the start or after a character that is not a letter, a digit or `_`, followed by a letter or a digit: what
 *  GitHub reads as a mention. */
const MENTION = /(^|[^A-Za-z0-9_])@(?=[A-Za-z0-9])/g;
/** `#` before a digit, at the start, after any character that is not a letter, a digit or `_`, or after `owner/repo`. */
const REFERENCE = /(^|[^A-Za-z0-9_])#(?=\d)|(?<=[A-Za-z0-9_.-]\/[A-Za-z0-9_.-]{1,100})#(?=\d)/g;
const GH = /\b(GH)-(?=\d)/gi;
/** The address of an issue, a pull request or a discussion on github.com, up to its number. */
const ADDRESS = /(https?:\/\/(?:www\.)?github\.com\/[^\s/]+\/[^\s/]+\/(?:issues|pull|pulls|discussions)\/)(?=\d)/gi;

export function escapeValue(text: unknown): string {
  return String(text ?? "")
    .replace(ENTITY, `&${ZWSP}`)
    .replace(MENTION, `$1@${ZWSP}`)
    .replace(REFERENCE, (_m, lead: string | undefined) => `${lead ?? ""}#${ZWSP}`)
    .replace(GH, `$1${ZWSP}-`)
    .replace(ADDRESS, `$1${ZWSP}`);
}
