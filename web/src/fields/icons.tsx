import {
  AvatarIcon, CalendarIcon, CheckboxIcon, ClockIcon, Component1Icon, Component2Icon, CounterClockwiseClockIcon, CursorArrowIcon, EnvelopeClosedIcon, FileIcon, StopwatchIcon,
  IdCardIcon, Link2Icon, ListBulletIcon, MobileIcon, PersonIcon, RadiobuttonIcon, ReaderIcon, Share1Icon, StarIcon,
  TextAlignLeftIcon, TextIcon,
} from "@radix-ui/react-icons";
import type { ComponentType, CSSProperties } from "react";

function Glyph({ children }: { children: string }) {
  return (
    <span style={{ width: 15, height: 15, display: "inline-flex", alignItems: "center", justifyContent: "center", fontWeight: 800, fontSize: 12, letterSpacing: "-0.04em" }}>
      {children}
    </span>
  );
}
const NumberIcon = () => <Glyph>#</Glyph>;
const FormulaIcon = () => <Glyph>fx</Glyph>;
const SubitemMathIcon = () => <Glyph>Σ</Glyph>;

export const TYPE_ICONS: Record<string, ComponentType> = {
  text: TextIcon,
  long_text: TextAlignLeftIcon,
  number: NumberIcon,
  rating: StarIcon,
  time_tracking: StopwatchIcon,
  checkbox: CheckboxIcon,
  date: CalendarIcon,
  single_select: RadiobuttonIcon,
  multi_select: ListBulletIcon,
  people: PersonIcon,
  email: EnvelopeClosedIcon,
  phone: MobileIcon,
  url: Link2Icon,
  file: FileIcon,
  connection: Share1Icon,
  reference: ReaderIcon,
  record: Component1Icon,
  record_field: Component2Icon,
  formula: FormulaIcon,
  subitem_math: SubitemMathIcon,
  button: CursorArrowIcon,
  created_at: ClockIcon,
  updated_at: CounterClockwiseClockIcon,
  created_by: AvatarIcon,
  updated_by: AvatarIcon,
  auto_number: IdCardIcon,
};

export const MDI_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** A Material Design Icons glyph in currentColor, masked from /mdi/<name>.svg (served by the plugin in vite.config.ts).
 *  An unknown name loads nothing and renders blank. */
export function MdiIcon({ name, size = 15 }: { name: string; size?: number }) {
  if (!MDI_NAME.test(name)) return null;
  const style = { width: size, height: size, "--mdi": `url("${import.meta.env.BASE_URL}mdi/${name}.svg")` } as CSSProperties;
  return <span className="mdi-icon" style={style} />;
}

const LOGO_NAME = /^[a-z0-9-]+\.svg$/;

/** An integration's mark: the service's own shape when it has one (`ProviderMeta.logo`, a one-color SVG in
 *  public/integrations/), else its MDI icon; both masked in currentColor, so they take the theme's colors. */
export function ProviderIcon({ provider, size = 15 }: { provider?: { icon: string; logo: string }; size?: number }) {
  if (!provider?.logo || !LOGO_NAME.test(provider.logo)) return <MdiIcon name={provider?.icon ?? "puzzle-outline"} size={size} />;
  const style = { width: size, height: size, "--mdi": `url("${import.meta.env.BASE_URL}integrations/${provider.logo}")` } as CSSProperties;
  return <span className="mdi-icon" style={style} />;
}

/** A column's icon: its custom MDI icon (`Field.icon`) when set, else its type's. */
export function TypeIcon({ type, icon }: { type: string; icon?: string | null }) {
  const I = TYPE_ICONS[type] ?? TextIcon;
  return <span className="type-icon">{icon && MDI_NAME.test(icon) ? <MdiIcon name={icon} /> : <I />}</span>;
}
