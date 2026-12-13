/**
 * Company navigation configuration for the SOC 2 compliance product.
 *
 * The substrate's <TopNav /> reads the NAV_CONFIG export to render the
 * sticky nav strip: `primary` entries render as top-level links and each
 * `groups` entry renders as a labeled dropdown menu. Entries flagged
 * `adminOnly` are filtered out of the public nav and are only rendered
 * for operator/admin sessions.
 *
 * Shape is substrate-fixed — extend by appending entries to `primary`
 * and `groups` only; do not rename the exported types or the export.
 */

export interface NavLink {
  /** Absolute in-app path the link points to. */
  href: string;
  /** Visible label rendered by <TopNav />. */
  label: string;
  /** When true, hidden from the public nav (operator/admin sessions only). */
  adminOnly?: boolean;
}

export interface NavGroup {
  /** Visible label for the dropdown trigger. */
  label: string;
  /** Links rendered inside the dropdown menu. */
  links: NavLink[];
  /** When true, the entire group is hidden from the public nav. */
  adminOnly?: boolean;
}

export interface NavConfig {
  primary: NavLink[];
  groups: NavGroup[];
}

export const NAV_CONFIG: NavConfig = {
  primary: [
    { href: "/connect", label: "Connect" },
    { href: "/policies", label: "Policies" },
    { href: "/gaps", label: "Gaps" },
  ],
  groups: [
    {
      label: "Evidence",
      links: [
        { href: "/controls", label: "Controls" },
        { href: "/drift", label: "Drift" },
        { href: "/export", label: "Export" },
      ],
    },
    {
      label: "Integrations",
      links: [{ href: "/integrations", label: "Jira & Linear" }],
    },
    {
      label: "Resources",
      links: [{ href: "/cost-calculator", label: "Cost Calculator" }],
    },
    {
      label: "Admin",
      adminOnly: true,
      links: [
        {
          href: "/admin/review-queue",
          label: "Review Queue",
          adminOnly: true,
        },
        {
          href: "/admin/connector-health",
          label: "Connector Health",
          adminOnly: true,
        },
      ],
    },
  ],
};
