import React from 'react'
import type { GroupCallMode } from '../groupCall/types'
import { VideoCallIcon, VoiceCallIcon } from './CallIcons'

interface GroupCallBannerProps {
  mode: GroupCallMode
  onJoin: () => void
}

export const GroupCallBanner: React.FC<GroupCallBannerProps> = ({ mode, onJoin }) => {
  return (
    <div className="group-call-banner">
      <div className="banner-content">
        <div className="banner-icon">
          {mode === 'video' ? <VideoCallIcon size={22} /> : <VoiceCallIcon size={22} />}
        </div>
        <div className="banner-text">
          <strong>Активный {mode === 'video' ? 'видео чат' : 'голосовой чат'}</strong>
          <span>Нажмите, чтобы присоединиться</span>
        </div>
      </div>
      <button className="banner-join-btn" onClick={onJoin}>
        Присоединиться
      </button>
    </div>
  )
}