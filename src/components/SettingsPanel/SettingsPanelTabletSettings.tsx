import { useEffect, useState } from 'react';
import { useI18n } from '@/i18n';
import { useSettingsStore } from '@/stores/settings';
import { useTabletStore, type BackendType, type TabletStatus } from '@/stores/tablet';
import { detectPlatformKind } from '@/utils/platform';
import { PressureCurveEditor } from './PressureCurveEditor';
import { RawTabletInputPad } from './RawTabletInputPad';
import { getPressureCurvePresetPoints } from '@/utils/pressureCurve';

const POINTER_DIAG_UPDATE_INTERVAL_MS = 66;

function getTabletStatusColor(status: TabletStatus): string {
  if (status === 'Connected') return '#4f4';
  if (status === 'Error') return '#f44';
  return '#888';
}

function getTabletStatusLabel(status: TabletStatus, t: (key: string) => string): string {
  if (status === 'Connected') return t('settings.tablet.status.value.connected');
  if (status === 'Error') return t('settings.tablet.status.value.error');
  return t('settings.tablet.status.value.disconnected');
}

function getPollingRateLabel(
  rate: number,
  t: (key: string, params?: Record<string, number>) => string
): string {
  return t('settings.tablet.configuration.pollingRateHz', { rate });
}

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

interface PointerEventDiagnosticsSnapshot {
  eventType: string;
  pointerType: string;
  pointerId: number;
  pressure: number;
  webkitForce: number | null;
  tiltX: number;
  tiltY: number;
  normalizedTiltX: number;
  normalizedTiltY: number;
  twist: number;
  altitudeAngleRad: number | null;
  azimuthAngleRad: number | null;
  buttons: number;
  isPrimary: boolean;
  timeStamp: number;
}

function clampSignedUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-1, Math.min(1, value));
}

function normalizeTiltDegrees(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return clampSignedUnit(value / 90);
}

function normalizeRotationDegrees(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return ((value % 360) + 360) % 360;
}

function toFixed(value: number, digits: number = 3): string {
  if (!Number.isFinite(value)) return '-';
  return value.toFixed(digits);
}

function toDegreesString(rad: number | null): string {
  if (rad === null || !Number.isFinite(rad)) return '-';
  return ((rad * 180) / Math.PI).toFixed(1);
}

function formatRawPressureValue(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'N/A';
  return `${Math.max(0, Math.round(value))}`;
}

function resolveRawPressureRatio(
  rawPressure: number | null | undefined,
  rawPressureMax: number | null | undefined
): number | null {
  if (
    typeof rawPressure !== 'number' ||
    !Number.isFinite(rawPressure) ||
    typeof rawPressureMax !== 'number' ||
    !Number.isFinite(rawPressureMax) ||
    rawPressureMax <= 0
  ) {
    return null;
  }
  return rawPressure / rawPressureMax;
}

export function TabletSettings() {
  const { t } = useI18n();
  const {
    tablet,
    setTabletBackend,
    setPollingRate,
    setAutoStart,
    setPressureCurve,
    setPressureCurvePoints,
    setPressureInputGuaranteesDab,
  } = useSettingsStore();

  const {
    status,
    backend,
    requestedBackend,
    activeBackend,
    info,
    isInitialized,
    isStreaming,
    currentPoint,
    inProximity,
    init,
    switchBackend,
    start,
    stop,
    refresh,
  } = useTabletStore();

  const statusColor = getTabletStatusColor(status);
  const statusLabel = getTabletStatusLabel(status, t);
  const [pointerDiag, setPointerDiag] = useState<PointerEventDiagnosticsSnapshot | null>(null);
  const platformKind = detectPlatformKind();
  const preferredNativeBackend: BackendType =
    platformKind === 'macos' ? 'macnative' : platformKind === 'windows' ? 'wintab' : 'pointerevent';
  const showBackendToggle = platformKind === 'windows' || platformKind === 'macos';
  const activeBackendLower =
    typeof activeBackend === 'string' ? activeBackend.toLowerCase() : 'none';
  const isRunningInTauri = isTauriRuntime();
  const isWebRuntime = !isRunningInTauri;
  const statusColorDisplay = isWebRuntime ? '#4f8cff' : statusColor;
  const statusLabelDisplay = isWebRuntime
    ? t('settings.tablet.status.value.pointerEvent')
    : statusLabel;
  const requestedBackendDisplay = isRunningInTauri ? requestedBackend : 'pointerevent';
  const activeBackendDisplay =
    isRunningInTauri || activeBackendLower !== 'none' ? activeBackend : 'pointerevent';
  const isNativeBackendActive =
    activeBackendLower === 'wintab' || activeBackendLower === 'macnative';
  const toggleTargetBackend: BackendType = isNativeBackendActive
    ? 'pointerevent'
    : preferredNativeBackend;
  const toggleBackendLabel = isNativeBackendActive
    ? t('settings.tablet.backendSwitch.usePointerEvent')
    : platformKind === 'macos'
      ? t('settings.tablet.backendSwitch.useMacNative')
      : platformKind === 'windows'
        ? t('settings.tablet.backendSwitch.useWinTab')
        : t('settings.tablet.backendSwitch.usePointerEvent');
  const backendSwitchOptions = {
    pollingRate: tablet.pollingRate,
    pressureCurve: tablet.pressureCurve,
  };

  const handleResetPressureCurve = (): void => {
    const preset = 'linear';
    setPressureCurve(preset);
    setPressureCurvePoints(getPressureCurvePresetPoints(preset));
  };

  const handleInit = async () => {
    await init({
      backend: tablet.backend,
      ...backendSwitchOptions,
    });
    if (tablet.autoStart) {
      await start();
    }
  };

  const handleToggleStream = async () => {
    if (isStreaming) {
      await stop();
    } else {
      await start();
    }
  };

  const handleToggleBackend = async () => {
    const switched = await switchBackend(toggleTargetBackend, backendSwitchOptions);
    if (switched) {
      setTabletBackend(toggleTargetBackend);
    }
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;

    let timeoutId: number | null = null;
    let pending: PointerEventDiagnosticsSnapshot | null = null;

    const flush = () => {
      timeoutId = null;
      if (pending) {
        setPointerDiag(pending);
        pending = null;
      }
    };

    const scheduleFlush = () => {
      if (timeoutId !== null) return;
      timeoutId = window.setTimeout(flush, POINTER_DIAG_UPDATE_INTERVAL_MS);
    };

    const onPointer = (event: Event) => {
      const pe = event as PointerEvent & {
        twist?: number;
        altitudeAngle?: number;
        azimuthAngle?: number;
        webkitForce?: number;
      };

      const isHighFrequencyPointerEvent =
        pe.type === 'pointermove' || pe.type === 'pointerrawupdate';
      if (isHighFrequencyPointerEvent && pe.buttons !== 0) {
        const eventTarget = pe.target instanceof Element ? pe.target : null;
        const elementAtPoint =
          Number.isFinite(pe.clientX) && Number.isFinite(pe.clientY)
            ? document.elementFromPoint(pe.clientX, pe.clientY)
            : null;
        const hitElement = eventTarget ?? elementAtPoint;
        if (hitElement?.closest('.settings-main')) {
          return;
        }
      }

      const rawTiltX = Number.isFinite(pe.tiltX) ? pe.tiltX : 0;
      const rawTiltY = Number.isFinite(pe.tiltY) ? pe.tiltY : 0;
      const rawTwist = Number.isFinite(pe.twist) ? pe.twist! : 0;
      const normalizedTwist = ((rawTwist % 360) + 360) % 360;

      pending = {
        eventType: pe.type,
        pointerType: typeof pe.pointerType === 'string' ? pe.pointerType : 'unknown',
        pointerId: Number.isFinite(pe.pointerId) ? pe.pointerId : 0,
        pressure: Number.isFinite(pe.pressure) ? pe.pressure : 0,
        webkitForce: Number.isFinite(pe.webkitForce) ? pe.webkitForce! : null,
        tiltX: rawTiltX,
        tiltY: rawTiltY,
        normalizedTiltX: normalizeTiltDegrees(rawTiltX),
        normalizedTiltY: normalizeTiltDegrees(rawTiltY),
        twist: normalizedTwist,
        altitudeAngleRad: Number.isFinite(pe.altitudeAngle) ? pe.altitudeAngle! : null,
        azimuthAngleRad: Number.isFinite(pe.azimuthAngle) ? pe.azimuthAngle! : null,
        buttons: Number.isFinite(pe.buttons) ? pe.buttons : 0,
        isPrimary: Boolean(pe.isPrimary),
        timeStamp: Number.isFinite(pe.timeStamp) ? pe.timeStamp : 0,
      };
      scheduleFlush();
    };

    const options: AddEventListenerOptions = { capture: true, passive: true };
    window.addEventListener('pointerdown', onPointer, options);
    window.addEventListener('pointermove', onPointer, options);
    window.addEventListener('pointerup', onPointer, options);
    window.addEventListener('pointercancel', onPointer, options);
    window.addEventListener('pointerrawupdate', onPointer, options);

    return () => {
      window.removeEventListener('pointerdown', onPointer, options);
      window.removeEventListener('pointermove', onPointer, options);
      window.removeEventListener('pointerup', onPointer, options);
      window.removeEventListener('pointercancel', onPointer, options);
      window.removeEventListener('pointerrawupdate', onPointer, options);
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
      }
    };
  }, []);

  const pointerRawUpdateSupported = typeof window !== 'undefined' && 'onpointerrawupdate' in window;
  const liveInputSourceHint = isNativeBackendActive
    ? activeBackendLower === 'macnative'
      ? t('settings.tablet.liveInput.macnative')
      : t('settings.tablet.liveInput.wintab')
    : t('settings.tablet.liveInput.pointerEvent', {
        support: pointerRawUpdateSupported ? t('common.yes') : t('common.no'),
      });
  const pointerEventLooksMouseOnly =
    !isNativeBackendActive &&
    pointerDiag !== null &&
    pointerDiag.pointerType === 'mouse' &&
    pointerDiag.pressure <= 0 &&
    (pointerDiag.webkitForce === null || pointerDiag.webkitForce <= 0);
  const liveInputCardTitle = isNativeBackendActive
    ? activeBackendLower === 'macnative'
      ? t('settings.tablet.live.macnativeTitle')
      : t('settings.tablet.live.wintabTitle')
    : t('settings.tablet.live.pointerEventTitle');
  const rawPressureMax =
    activeBackendLower === 'wintab'
      ? (currentPoint?.raw_pressure_max ?? null)
      : info && Number.isFinite(info.pressure_range[1])
        ? info.pressure_range[1]
        : null;
  const rawPressureRatio = resolveRawPressureRatio(currentPoint?.raw_pressure, rawPressureMax);
  const liveInputCard = (
    <div className="tablet-live-card">
      {isNativeBackendActive ? (
        currentPoint ? (
          <>
            <div className="status-row">
              <span>{t('settings.tablet.live.inProximity')}</span>
              <span>{inProximity ? t('common.true') : t('common.false')}</span>
            </div>
            <div className="status-row">
              <span>{t('settings.tablet.live.sampleSeqStream')}</span>
              <span>
                {currentPoint.seq} / {currentPoint.stroke_id}
              </span>
            </div>
            <div className="status-row">
              <span>{t('settings.tablet.live.phase')}</span>
              <span>{currentPoint.phase}</span>
            </div>
            {activeBackendLower === 'wintab' ? (
              <>
                <div className="status-row">
                  <span>{t('settings.tablet.live.rawPressure')}</span>
                  <span>{formatRawPressureValue(currentPoint.raw_pressure)}</span>
                </div>
                <div className="status-row">
                  <span>{t('settings.tablet.live.rawPressureMax')}</span>
                  <span>{formatRawPressureValue(rawPressureMax)}</span>
                </div>
                <div className="status-row">
                  <span>{t('settings.tablet.live.rawPressureRatio')}</span>
                  <span>{rawPressureRatio === null ? 'N/A' : toFixed(rawPressureRatio, 6)}</span>
                </div>
              </>
            ) : (
              <>
                <div className="status-row">
                  <span>{t('settings.tablet.live.pressure')}</span>
                  <span>{toFixed(currentPoint.pressure, 4)}</span>
                </div>
                <div className="status-row">
                  <span>{t('settings.tablet.live.tiltRaw')}</span>
                  <span>
                    {toFixed(currentPoint.tilt_x, 1)} / {toFixed(currentPoint.tilt_y, 1)}
                  </span>
                </div>
                <div className="status-row">
                  <span>{t('settings.tablet.live.tiltNormalized')}</span>
                  <span>
                    {toFixed(normalizeTiltDegrees(currentPoint.tilt_x), 4)} /{' '}
                    {toFixed(normalizeTiltDegrees(currentPoint.tilt_y), 4)}
                  </span>
                </div>
                <div className="status-row">
                  <span>{t('settings.tablet.live.rotation')}</span>
                  <span>{toFixed(normalizeRotationDegrees(currentPoint.rotation), 1)}°</span>
                </div>
              </>
            )}
            <div className="status-row">
              <span>{t('settings.tablet.live.sourcePointerId')}</span>
              <span>
                {currentPoint.source} / {currentPoint.pointer_id}
              </span>
            </div>
            <div className="status-row">
              <span>{t('settings.tablet.live.hostDeviceTime')}</span>
              <span>
                {toFixed(currentPoint.host_time_us / 1000, 3)} ms /{' '}
                {toFixed((currentPoint.device_time_us ?? currentPoint.host_time_us) / 1000, 3)} ms
              </span>
            </div>
          </>
        ) : (
          <div className="tablet-live-empty">{t('settings.tablet.live.noNativeSample')}</div>
        )
      ) : pointerDiag ? (
        <>
          <div className="status-row">
            <span>{t('settings.tablet.live.lastEvent')}</span>
            <span>{pointerDiag.eventType}</span>
          </div>
          <div className="status-row">
            <span>{t('settings.tablet.live.pointerType')}</span>
            <span>{pointerDiag.pointerType}</span>
          </div>
          <div className="status-row">
            <span>{t('settings.tablet.live.pointerId')}</span>
            <span>{pointerDiag.pointerId}</span>
          </div>
          <div className="status-row">
            <span>{t('settings.tablet.live.pressure')}</span>
            <span>{toFixed(pointerDiag.pressure, 4)}</span>
          </div>
          <div className="status-row">
            <span>{t('settings.tablet.live.webkitForce')}</span>
            <span>{toFixed(pointerDiag.webkitForce ?? Number.NaN, 4)}</span>
          </div>
          <div className="status-row">
            <span>{t('settings.tablet.live.tiltRaw')}</span>
            <span>
              {toFixed(pointerDiag.tiltX, 1)} / {toFixed(pointerDiag.tiltY, 1)}
            </span>
          </div>
          <div className="status-row">
            <span>{t('settings.tablet.live.tiltNormalized')}</span>
            <span>
              {toFixed(pointerDiag.normalizedTiltX, 4)} / {toFixed(pointerDiag.normalizedTiltY, 4)}
            </span>
          </div>
          <div className="status-row">
            <span>{t('settings.tablet.live.twistRotation')}</span>
            <span>{toFixed(pointerDiag.twist, 1)}°</span>
          </div>
          <div className="status-row">
            <span>{t('settings.tablet.live.altitudeAzimuth')}</span>
            <span>
              {toFixed(pointerDiag.altitudeAngleRad ?? Number.NaN, 4)} rad (
              {toDegreesString(pointerDiag.altitudeAngleRad)}°) /{' '}
              {toFixed(pointerDiag.azimuthAngleRad ?? Number.NaN, 4)} rad (
              {toDegreesString(pointerDiag.azimuthAngleRad)}°)
            </span>
          </div>
          <div className="status-row">
            <span>{t('settings.tablet.live.buttonsPrimary')}</span>
            <span>
              {pointerDiag.buttons} / {pointerDiag.isPrimary ? t('common.true') : t('common.false')}
            </span>
          </div>
          <div className="status-row">
            <span>{t('settings.tablet.live.eventTimestamp')}</span>
            <span>{toFixed(pointerDiag.timeStamp, 1)} ms</span>
          </div>
          {pointerEventLooksMouseOnly && (
            <div className="status-row status-row-warning">
              <span>{t('settings.tablet.live.warning')}</span>
              <span>{t('settings.tablet.live.mouseOnlyWarning')}</span>
            </div>
          )}
        </>
      ) : (
        <div className="tablet-live-empty">{t('settings.tablet.live.noPointerEvent')}</div>
      )}
      <div className="tablet-live-hint">{liveInputSourceHint}</div>
    </div>
  );

  return (
    <div className="settings-content">
      <h3 className="settings-section-title">{t('settings.tab.tablet')}</h3>

      {isWebRuntime && (
        <div className="settings-section">
          <label className="settings-label">{t('settings.tablet.webMode.title')}</label>
          <div className="tablet-live-hint">{t('settings.tablet.webMode.description')}</div>
        </div>
      )}

      {isRunningInTauri && isInitialized && showBackendToggle && (
        <div className="settings-section">
          <label className="settings-label">{t('settings.tablet.backendSwitch.title')}</label>
          <div className="settings-actions">
            <button className="settings-btn" onClick={handleToggleBackend}>
              {toggleBackendLabel}
            </button>
          </div>
        </div>
      )}

      <div className="settings-section">
        <label className="settings-label">{t('settings.tablet.pressureCurve.title')}</label>
        <div className="pressure-curve-section">
          <PressureCurveEditor
            points={tablet.pressureCurvePoints}
            onChange={setPressureCurvePoints}
          />
          <div className="pressure-curve-labels">
            <span>{t('settings.tablet.pressureCurve.lowPressure')}</span>
            <span>{t('settings.tablet.pressureCurve.highPressure')}</span>
          </div>
          <div className="pressure-curve-preset-row">
            <span>{t('settings.tablet.pressureCurve.preset')}</span>
            <div className="settings-actions">
              <button className="settings-btn" onClick={handleResetPressureCurve}>
                {t('settings.tablet.pressureCurve.reset')}
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="settings-section">
        <label className="settings-label">{t('settings.tablet.rawPad.title')}</label>
        <div className="tablet-raw-debug-stack">
          <RawTabletInputPad />
          <div className="tablet-raw-debug-values">
            <label className="settings-label tablet-raw-debug-values__label">
              {liveInputCardTitle}
            </label>
            {liveInputCard}
          </div>
        </div>
      </div>

      <div className="settings-section">
        <label className="settings-label">{t('settings.tablet.dynamics.title')}</label>
        <div className="settings-row">
          <span className="settings-description">
            {t('settings.tablet.dynamics.pressureInputGuaranteesDab')}
          </span>
          <label className="toggle-switch">
            <input
              type="checkbox"
              checked={tablet.pressureInputGuaranteesDab}
              onChange={(e) => setPressureInputGuaranteesDab(e.target.checked)}
            />
            <span className="toggle-slider" />
          </label>
        </div>
      </div>

      <div className="settings-section">
        <label className="settings-label">{t('settings.tablet.status.title')}</label>
        <div className="tablet-status-info">
          <div className="status-row">
            <span>{t('settings.tablet.status.status')}</span>
            <span style={{ color: statusColorDisplay }}>{statusLabelDisplay}</span>
          </div>
          <div className="status-row">
            <span>{t('settings.tablet.status.requestedBackend')}</span>
            <span>{requestedBackendDisplay}</span>
          </div>
          <div className="status-row">
            <span>{t('settings.tablet.status.activeBackend')}</span>
            <span>{activeBackendDisplay}</span>
          </div>
          {info && (
            <>
              <div className="status-row">
                <span>{t('settings.tablet.status.device')}</span>
                <span>{info.name}</span>
              </div>
              <div className="status-row">
                <span>{t('settings.tablet.status.backend')}</span>
                <span>{backend}</span>
              </div>
              <div className="status-row">
                <span>{t('settings.tablet.status.pressureRange')}</span>
                <span>
                  {info.pressure_range[0]} - {info.pressure_range[1]}
                </span>
              </div>
            </>
          )}
        </div>
      </div>

      {isRunningInTauri && !isInitialized && (
        <div className="settings-section">
          <label className="settings-label">{t('settings.tablet.configuration.title')}</label>

          <div className="settings-row">
            <span>{t('settings.tablet.configuration.backend')}</span>
            <select
              className="settings-select"
              value={tablet.backend}
              onChange={(e) => setTabletBackend(e.target.value as BackendType)}
            >
              {platformKind === 'windows' && (
                <option value="wintab">{t('settings.tablet.configuration.winTabOnly')}</option>
              )}
              {platformKind === 'macos' && (
                <option value="macnative">
                  {t('settings.tablet.configuration.macNativeOnly')}
                </option>
              )}
              <option value="pointerevent">
                {t('settings.tablet.configuration.pointerEventOnly')}
              </option>
            </select>
          </div>

          <div className="settings-row">
            <span>{t('settings.tablet.configuration.pollingRate')}</span>
            <select
              className="settings-select"
              value={tablet.pollingRate}
              onChange={(e) => setPollingRate(Number(e.target.value))}
            >
              <option value={100}>{getPollingRateLabel(100, t)}</option>
              <option value={200}>{getPollingRateLabel(200, t)}</option>
              <option value={500}>{getPollingRateLabel(500, t)}</option>
              <option value={1000}>{getPollingRateLabel(1000, t)}</option>
            </select>
          </div>

          <div className="settings-row">
            <span>{t('settings.tablet.configuration.autoStart')}</span>
            <label className="toggle-switch">
              <input
                type="checkbox"
                checked={tablet.autoStart}
                onChange={(e) => setAutoStart(e.target.checked)}
              />
              <span className="toggle-slider" />
            </label>
          </div>
        </div>
      )}

      {isRunningInTauri && (
        <div className="settings-section">
          <label className="settings-label">{t('settings.tablet.actions.title')}</label>
          <div className="settings-actions">
            {!isInitialized ? (
              <button className="settings-btn primary" onClick={handleInit}>
                {t('settings.tablet.actions.initialize')}
              </button>
            ) : (
              <>
                <button
                  className={`settings-btn ${isStreaming ? 'danger' : 'primary'}`}
                  onClick={handleToggleStream}
                >
                  {isStreaming
                    ? t('settings.tablet.actions.stop')
                    : t('settings.tablet.actions.start')}
                </button>
                <button className="settings-btn" onClick={refresh}>
                  {t('settings.tablet.actions.refresh')}
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
