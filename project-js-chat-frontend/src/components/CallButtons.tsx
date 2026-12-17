import type { CallMode, UserProfile } from '../types'
import { VideoCallIcon, VoiceCallIcon } from './CallIcons'

type CallButtonsProps = {
  peer: UserProfile
  disabled: boolean
  onCall: (mode: CallMode) => void
}

function CallButtons({ peer, disabled, onCall }: CallButtonsProps) {
  return (
    <div className="call-buttons">
      <button
        type="button"
        className="icon-btn call-btn"
        aria-label={`Позвонить ${peer.username}`}
        title="Позвонить"
        disabled={disabled}
        onClick={() => onCall('audio')}
      >
        <VoiceCallIcon size={18} />
      </button>
      <button
        type="button"
        className="icon-btn call-btn"
        aria-label={`Видеозвонок ${peer.username}`}
        title="Видеозвонок"
        disabled={disabled}
        onClick={() => onCall('video')}
      >
        <VideoCallIcon size={18} />
      </button>
    </div>
  )
}

export default CallButtons
