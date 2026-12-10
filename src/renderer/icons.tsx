import { type SVGProps, useId } from 'react';

type IconProps = SVGProps<SVGSVGElement>;

function Icon({
  size = 15,
  children,
  ...props
}: IconProps & { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {children}
    </svg>
  );
}

export function WaveformIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="M4 10v4" />
      <path d="M8 6v12" />
      <path d="M12 3v18" />
      <path d="M16 7v10" />
      <path d="M20 10v4" />
    </Icon>
  );
}

// The app's own mark, as in its icon: a sound wave (your voice) that runs
// into three linked nodes (the agents it hands work to), purple to teal.
export function BrandMark({ size = 16 }: { size?: number }) {
  const id = useId();
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <defs>
        <linearGradient
          id={id}
          x1="1"
          y1="12"
          x2="23"
          y2="12"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#9d7bff" />
          <stop offset="0.55" stopColor="#5cc8ff" />
          <stop offset="1" stopColor="#2de2c5" />
        </linearGradient>
      </defs>
      <g stroke={`url(#${id})`}>
        <path d="M1.5 12h1.5c1 0 1-3.5 2-3.5s1 8 2 8 1-11 2-11 1 9 2 9 1-4 2-4h3" />
        <path d="M18 7.2 21.2 12 18 16.8M18 7.2v9.6M17 12h4.2" />
        <circle cx="18" cy="7.2" r="1.6" />
        <circle cx="21.2" cy="12" r="1.6" />
        <circle cx="18" cy="16.8" r="1.6" />
      </g>
    </svg>
  );
}

export function LayersIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="m12 2 9 4.5-9 4.5-9-4.5L12 2Z" />
      <path d="m3 12 9 4.5 9-4.5" />
      <path d="m3 17.5 9 4.5 9-4.5" />
    </Icon>
  );
}

export function FolderIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="M3 6.5A2.5 2.5 0 0 1 5.5 4H9l2 2h7.5A2.5 2.5 0 0 1 21 8.5v9a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-11Z" />
    </Icon>
  );
}

export function SettingsIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <circle cx="12" cy="12" r="3" />
    </Icon>
  );
}

export function MicIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <rect x="9" y="2" width="6" height="11" rx="3" />
      <path d="M5 10a7 7 0 0 0 14 0" />
      <path d="M12 17v5" />
      <path d="M8 22h8" />
    </Icon>
  );
}

export function MicOffIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="m2 2 20 20" />
      <path d="M18.89 13.23A7.12 7.12 0 0 0 19 10" />
      <path d="M5 10a7 7 0 0 0 11.95 4.95" />
      <path d="M15 9.34V5a3 3 0 0 0-5.68-1.33" />
      <path d="M9 9v1a3 3 0 0 0 5.12 2.12" />
      <path d="M12 17v5" />
      <path d="M8 22h8" />
    </Icon>
  );
}

export function PlusIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </Icon>
  );
}

export function ArrowUpIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="M12 19V5" />
      <path d="m5 12 7-7 7 7" />
    </Icon>
  );
}

export function XIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="M18 6 6 18" />
      <path d="m6 6 12 12" />
    </Icon>
  );
}

export function SlidersIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="M4 21v-7" />
      <path d="M4 10V3" />
      <path d="M12 21v-9" />
      <path d="M12 8V3" />
      <path d="M20 21v-5" />
      <path d="M20 12V3" />
      <path d="M2 14h4" />
      <path d="M10 8h4" />
      <path d="M18 16h4" />
    </Icon>
  );
}

export function TerminalIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="m4 17 6-6-6-6" />
      <path d="M12 19h8" />
    </Icon>
  );
}

export function MessageIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </Icon>
  );
}

export function StopIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <rect x="6" y="6" width="12" height="12" rx="2" />
    </Icon>
  );
}

export function AlertIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="m10.29 3.86-8.48 14.14A2 2 0 0 0 3.53 21h16.94a2 2 0 0 0 1.72-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
    </Icon>
  );
}

export function ChevronDownIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="m6 9 6 6 6-6" />
    </Icon>
  );
}

export function SparkleIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3L12 3Z" />
    </Icon>
  );
}

export function HomeIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="M3 11l9-7 9 7" />
      <path d="M5 10v10h14V10" />
      <path d="M10 20v-6h4v6" />
    </Icon>
  );
}

export function ChevronRightIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="M9 6l6 6-6 6" />
    </Icon>
  );
}

export function FileIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
      <path d="M14 3v5h5" />
    </Icon>
  );
}

export function RefreshIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="M20 11a8 8 0 0 0-14.9-3.9L4 8.5" />
      <path d="M4 4v4.5h4.5" />
      <path d="M4 13a8 8 0 0 0 14.9 3.9l1.1-1.4" />
      <path d="M20 20v-4.5h-4.5" />
    </Icon>
  );
}

export function CheckIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="M20 6 9 17l-5-5" />
    </Icon>
  );
}

export function MinusIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="M5 12h14" />
    </Icon>
  );
}

export function PuzzleIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="M19.44 11.11a2.5 2.5 0 1 0-3.55-3.55L15 8.44V5a1 1 0 0 0-1-1h-3.44l.89-.89a2.5 2.5 0 1 0-3.55 3.55l.89.89H5a1 1 0 0 0-1 1v3.44l.89-.89a2.5 2.5 0 1 1 3.55 3.55l-.89.89V19a1 1 0 0 0 1 1h3.44l-.89-.89a2.5 2.5 0 1 1 3.55-3.55l.89.89H19a1 1 0 0 0 1-1v-3.44l-.89.89a2.5 2.5 0 1 1-3.55-3.55z" />
    </Icon>
  );
}

export function GlobeIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
    </Icon>
  );
}

export function ArrowLeftIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="M19 12H5" />
      <path d="m12 19-7-7 7-7" />
    </Icon>
  );
}

export function ArrowRightIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <path d="M5 12h14" />
      <path d="m12 5 7 7-7 7" />
    </Icon>
  );
}

export function PanelLeftIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M9 4v16" />
    </Icon>
  );
}

export function PanelRightIcon(props: IconProps & { size?: number }) {
  return (
    <Icon {...props}>
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M15 4v16" />
    </Icon>
  );
}
