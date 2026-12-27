import { commentDisciplineRule } from "./comment-discipline.mjs";
import { designNoRawColorLiteralRule } from "./design/design-no-raw-color-literal.mjs";
import { designNoRawColorRule } from "./design/design-no-raw-color.mjs";
import { designNoUnknownTokenRule } from "./design/design-no-unknown-token.mjs";
import { designScaleValueRule } from "./design/design-scale-value.mjs";
import { noBrokenRelativeLinksRule } from "./no-broken-relative-links.mjs";

export const repoRules = {
  meta: { name: "repo-rules" },
  rules: {
    "comment-discipline": commentDisciplineRule,
    "design-no-raw-color": designNoRawColorRule,
    "design-no-raw-color-literal": designNoRawColorLiteralRule,
    "design-no-unknown-token": designNoUnknownTokenRule,
    "design-scale-value": designScaleValueRule,
    "no-broken-relative-links": noBrokenRelativeLinksRule,
  },
};
