import React, { useState } from 'react';
import {
  X,
  Sliders,
  Radio,
  Server,
  Zap,
  Globe,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  Headphones,
} from 'lucide-react';
import { PlayerSettings, PlaybackEngineMode } from '../types';
import { setCustomApiBase, checkApiHealth } from '../services/api';

interface SettingsModalProps {
  settings: PlayerSettings;
  isOpen: boolean;
  onClose: () => void;
  onUpdateSettings: (newSettings: Partial<PlayerSettings>) => void;
}

const ENGINE_OPTIONS: Array<{ value: PlaybackEngineMode; label: string; desc: string }> = [
  { value: 'auto', label: 'Auto', desc: 'HTML5 background audio with YouTube embed fallback' },
  { value: 'html5', label: 'HTML5', desc: 'Direct background audio only (strict lock-screen mode)' },
  { value: 'youtube', label: 'Embed', desc: 'Legacy YouTube iframe (may pause when screen locks)' },
];

export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  isOpen,
  onClose,
  onUpdateSettings,
}) => {
  const [apiUrl, setApiUrl] = useState(() => {
    return (typeof window !== 'undefined' ? localStorage.getItem('ytm_api_base') : '') || '';
  });
  const [testStatus, setTestStatus] = useState<'idle' | 'testing' | 'ok' | 'warn' | 'fail'>('idle');
  const [testMessage, setTestMessage] = useState<string>('');

  const handleTestApi = async (urlToTest: string) => {
    setTestStatus('testing');
    setTestMessage('');
    const result = await checkApiHealth(urlToTest, 20000);
    setTestMessage(result.message);
    if (result.ok && result.hasStreaming) {
      setTestStatus('ok');
    } else if (result.ok && !result.hasStreaming) {
      setTestStatus('warn');
    } else {
      setTestStatus('fail');
    }
  };

  const handleSaveApi = () => {
    setCustomApiBase(apiUrl.trim() || null);
    handleTestApi(apiUrl);
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-md flex items-center justify-center p-4 select-none animate-in fade-in duration-150 overflow-y-auto">
      <div className="bg-[#121216] border border-white/10 rounded-3xl w-full max-w-md shadow-2xl p-6 space-y-5 relative my-auto max-h-[90vh] overflow-y-auto">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-white/5 pb-4">
          <div className="flex items-center gap-2.5">
            <Sliders className="w-5 h-5 text-red-500" />
            <h3 className="text-lg font-bold text-white tracking-tight">Player Settings</h3>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-full text-white/50 hover:text-white hover:bg-white/10 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Settings List */}
        <div className="space-y-5">
          {/* Background Audio / Playback Engine */}
          <div className="space-y-2.5">
            <span className="text-sm font-semibold text-white flex items-center gap-2">
              <Headphones className="w-4 h-4 text-emerald-400" />
              Background Audio Engine
            </span>
            <div className="grid grid-cols-3 gap-1.5 p-1 rounded-2xl bg-white/[0.04] border border-white/[0.08]">
              {ENGINE_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onUpdateSettings({ playbackEngine: opt.value })}
                  className={`py-2 px-2 rounded-xl text-xs font-semibold transition-all ${
                    settings.playbackEngine === opt.value
                      ? 'bg-red-500 text-white shadow-md shadow-red-500/30'
                      : 'text-white/60 hover:text-white hover:bg-white/5'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <p className="text-[11px] text-white/50 leading-relaxed">
              {ENGINE_OPTIONS.find((o) => o.value === settings.playbackEngine)?.desc}. Uses native HTML5 <code className="text-white/70">&lt;audio&gt;</code> streaming for iOS &amp; Android lock-screen playback.
            </p>
          </div>

          {/* Fallback Audio Mirror (BitChord-style JioSaavn 320kbps AAC) */}
          <div className="space-y-3 pt-3 border-t border-white/5">
            <div className="flex items-center justify-between gap-3">
              <div className="space-y-0.5 pr-2">
                <span className="text-sm font-semibold text-white">Fallback Audio Mirror (AAC 320)</span>
                <p className="text-[11px] text-white/50">
                  Matches blocked YouTube Music tracks on JioSaavn (320 kbps MP4) so background playback works on Render.
                </p>
              </div>
              <button
                type="button"
                onClick={() =>
                  onUpdateSettings({
                    enableFallbackMirror: !settings.enableFallbackMirror,
                    ...(!settings.enableFallbackMirror ? {} : { preferFallbackMirror: false }),
                  })
                }
                className={`w-12 h-6 rounded-full transition-colors relative shrink-0 ${
                  settings.enableFallbackMirror ? 'bg-emerald-500' : 'bg-white/20'
                }`}
              >
                <div
                  className={`w-5 h-5 rounded-full bg-white transition-transform transform absolute top-0.5 ${
                    settings.enableFallbackMirror ? 'translate-x-6' : 'translate-x-0.5'
                  }`}
                />
              </button>
            </div>

            {settings.enableFallbackMirror && (
              <div className="flex items-center justify-between gap-3 pl-2 border-l border-white/10">
                <div className="space-y-0.5 pr-2">
                  <span className="text-xs font-semibold text-white/90">Prefer Mirror First</span>
                  <p className="text-[11px] text-white/45">
                    Skips the YouTube probe first for faster track starts on Render.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    onUpdateSettings({ preferFallbackMirror: !settings.preferFallbackMirror })
                  }
                  className={`w-10 h-5 rounded-full transition-colors relative shrink-0 ${
                    settings.preferFallbackMirror ? 'bg-emerald-500' : 'bg-white/20'
                  }`}
                >
                  <div
                    className={`w-4 h-4 rounded-full bg-white transition-transform transform absolute top-0.5 ${
                      settings.preferFallbackMirror ? 'translate-x-5' : 'translate-x-0.5'
                    }`}
                  />
                </button>
              </div>
            )}
          </div>

          {/* Audio Quality */}
          <div className="flex items-center justify-between pt-3 border-t border-white/5 gap-3">
            <div className="space-y-0.5">
              <span className="text-sm font-semibold text-white">Audio Quality</span>
              <p className="text-[11px] text-white/50">MP4/AAC stream bitrate preference.</p>
            </div>
            <div className="flex items-center gap-1 p-1 rounded-xl bg-white/[0.05] border border-white/[0.08] shrink-0">
              {(['auto', 'high', 'medium'] as const).map((q) => (
                <button
                  key={q}
                  type="button"
                  onClick={() => onUpdateSettings({ audioQuality: q })}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold capitalize transition-all ${
                    settings.audioQuality === q
                      ? 'bg-white text-black'
                      : 'text-white/60 hover:text-white'
                  }`}
                >
                  {q}
                </button>
              ))}
            </div>
          </div>

          {/* Crossfade Duration Slider */}
          <div className="space-y-2 pt-3 border-t border-white/5">
            <div className="flex items-center justify-between text-sm">
              <span className="font-semibold text-white flex items-center gap-2">
                <Zap className="w-4 h-4 text-amber-400" />
                Crossfade Transitions
              </span>
              <span className="text-xs font-mono px-2 py-0.5 rounded-full bg-white/10 text-white/80">
                {settings.crossfadeDuration === 0 ? 'Off (Gapless)' : `${settings.crossfadeDuration}s`}
              </span>
            </div>
            <p className="text-[11px] text-white/50 leading-relaxed">
              Blends songs on desktop and Android foreground playback. On iOS (read-only volume) and while locked, playback uses single-element handoff.
            </p>
            <input
              type="range"
              min="0"
              max="12"
              step="1"
              value={settings.crossfadeDuration}
              onChange={(e) => onUpdateSettings({ crossfadeDuration: parseInt(e.target.value, 10) })}
              className="w-full h-1.5 bg-white/10 rounded-lg appearance-none cursor-pointer accent-red-500"
            />
            <div className="flex justify-between text-[10px] text-white/30 font-mono">
              <span>0s (Off)</span>
              <span>4s (Recommended)</span>
              <span>12s</span>
            </div>
          </div>

          {/* Smart Radio / Auto Queue */}
          <div className="flex items-center justify-between pt-3 border-t border-white/5">
            <div className="space-y-0.5 pr-4">
              <span className="text-sm font-semibold text-white flex items-center gap-2">
                <Radio className="w-4 h-4 text-red-400" />
                Auto-Queue Smart Radio
              </span>
              <p className="text-[11px] text-white/50">
                Pre-fetches and queues similar songs before your queue reaches the end.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onUpdateSettings({ autoQueueRadio: !settings.autoQueueRadio })}
              className={`w-12 h-6 rounded-full transition-colors relative shrink-0 ${
                settings.autoQueueRadio ? 'bg-red-500' : 'bg-white/20'
              }`}
            >
              <div
                className={`w-5 h-5 rounded-full bg-white transition-transform transform absolute top-0.5 ${
                  settings.autoQueueRadio ? 'translate-x-6' : 'translate-x-0.5'
                }`}
              />
            </button>
          </div>

          {/* Custom Backend API Server */}
          <div className="space-y-2 pt-3 border-t border-white/5">
            <div className="flex items-center justify-between text-sm">
              <span className="font-semibold text-white flex items-center gap-2">
                <Globe className="w-4 h-4 text-sky-400" />
                Backend API Server
              </span>
              {testStatus === 'testing' && (
                <span className="text-white/40 text-[11px]">Testing / waking...</span>
              )}
              {testStatus === 'ok' && (
                <span className="text-emerald-400 text-[11px] flex items-center gap-1 font-medium">
                  <CheckCircle2 className="w-3.5 h-3.5" /> Streaming Ready
                </span>
              )}
              {testStatus === 'warn' && (
                <span className="text-amber-400 text-[11px] flex items-center gap-1 font-medium">
                  <AlertTriangle className="w-3.5 h-3.5" /> No Stream Route
                </span>
              )}
              {testStatus === 'fail' && (
                <span className="text-red-400 text-[11px] flex items-center gap-1 font-medium">
                  <AlertCircle className="w-3.5 h-3.5" /> Unreachable
                </span>
              )}
            </div>
            <p className="text-[11px] text-white/50 leading-relaxed">
              Default is <code className="text-white/70">/api</code>. Background playback requires your Node.js (Render) or Cloudflare Worker backend exposing <code className="text-white/70">/api/stream/*</code>.
            </p>
            <div className="flex gap-2">
              <input
                type="text"
                placeholder="e.g. https://ytm-backend.onrender.com"
                value={apiUrl}
                onChange={(e) => {
                  setApiUrl(e.target.value);
                  setTestStatus('idle');
                  setTestMessage('');
                }}
                className="flex-1 bg-white/5 border border-white/10 rounded-xl px-3 py-1.5 text-xs text-white placeholder-white/20 focus:outline-none focus:border-red-500 transition-colors font-mono"
              />
              <button
                type="button"
                onClick={handleSaveApi}
                className="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 active:scale-95 text-xs font-semibold text-white transition-all shrink-0"
              >
                Save &amp; Test
              </button>
            </div>
            {testMessage && (
              <p
                className={`text-[11px] leading-snug ${
                  testStatus === 'ok'
                    ? 'text-emerald-400/80'
                    : testStatus === 'warn'
                    ? 'text-amber-300/90'
                    : 'text-rose-300/90'
                }`}
              >
                {testMessage}
              </p>
            )}
          </div>

          {/* Architecture Badge */}
          <div className="p-3.5 rounded-2xl bg-white/[0.03] border border-white/5 space-y-1.5 text-xs text-white/60">
            <div className="flex items-center gap-2 text-white font-medium">
              <Server className="w-4 h-4 text-emerald-400" />
              <span>Multi-Source HTML5 + Chunked Proxy</span>
            </div>
            <p className="text-[11px] text-white/40 leading-relaxed">
              Combines InnerTube bounded-range chunking, 320 kbps AAC/MP4 fallback matching, MediaSession lock-screen controls, and YouTube embed fallback.
            </p>
          </div>
        </div>

        {/* Done button */}
        <button
          onClick={onClose}
          className="w-full py-2.5 rounded-xl bg-white text-black font-semibold text-sm hover:bg-white/90 active:scale-98 transition-all"
        >
          Done
        </button>
      </div>
    </div>
  );
};
