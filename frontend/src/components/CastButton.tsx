import React from 'react';
import { Cast, Airplay } from 'lucide-react';

export interface CastUIState {
  kind: 'none' | 'cast' | 'airplay';
  canPrompt: boolean;
  hasDevices: boolean;
  isConnecting: boolean;
  isConnected: boolean;
  deviceName: string | null;
}

interface CastButtonProps {
  cast: CastUIState;
  onClick: () => void;
  size?: 'sm' | 'md';
  className?: string;
}

export const CastButton: React.FC<CastButtonProps> = ({
  cast,
  onClick,
  size = 'md',
  className = '',
}) => {
  if (!cast.canPrompt || cast.kind === 'none') return null;

  const isAirPlay = cast.kind === 'airplay';
  const Icon = isAirPlay ? Airplay : Cast;
  const iconClass = size === 'sm' ? 'w-4 h-4' : 'w-5 h-5';

  const label = cast.isConnected
    ? isAirPlay
      ? 'AirPlay Active'
      : `Casting to ${cast.deviceName || 'TV'}`
    : cast.isConnecting
    ? 'Connecting to Cast device...'
    : isAirPlay
    ? 'Play via AirPlay'
    : cast.hasDevices
    ? 'Cast to TV or speaker'
    : 'Cast to TV (searching for devices)';

  const colorClass = cast.isConnected
    ? 'text-emerald-400 bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30'
    : cast.isConnecting
    ? 'text-amber-300 bg-amber-500/10 animate-pulse'
    : cast.hasDevices
    ? 'text-white/70 hover:text-white hover:bg-white/10'
    : 'text-white/40 hover:text-white/80 hover:bg-white/10';

  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className={`p-2 rounded-xl active:scale-95 transition-all shrink-0 ${colorClass} ${className}`}
    >
      <Icon className={iconClass} />
    </button>
  );
};
