# Soft depth: backgrounds and motion

Status: approved 2026-12-26.

**Intent.** The LMS should look designed in both themes, not plain white or near-black, and move smoothly between screens.

**Goals**

- Light: lavender-to-sky background with a faint warm glow, softly tinted cards and fields, violet-tinted shadows.
- Dark: deep indigo with violet and teal glows, clearly lighter cards.
- The main glow follows the organisation's brand colour.
- Page content fades and lifts in about 0.2 s; pop-ups scale in gently; clickable cards rise slightly on hover; light and dark cross-fade.
- Lessons and quizzes: quieter, still background. Nothing decorative moves during a timed quiz.

**Non-goals.** Menus, page structure, wording, new dependencies.

**Constraints.** WCAG 2.2 AA text contrast on every surface, including over the glows; reduced-motion users see no motion; certificate printing unchanged; content must never depend on an animation to become visible; entrance transforms must not trap fixed pop-ups inside a page section.

**Approaches**

1. Soft depth: gentle glows behind calm cards. Picked: rich, but comfortable for long reading.
2. Bold gradients and glass cards: striking in a demo, tiring daily and harder to keep readable.

**Builder's calls.** Built from the shared colour tokens and CSS only. Exact colours, shadow values and easing are the builder's choice within the contrast tests.

**Done when.** Contrast tests, type check, lint and web tests pass, and each role's main screens are checked in a real browser in both themes, on desktop and phone.
