import React, { useEffect, useRef } from 'react'
import type { GroupCallParticipant } from './types'

interface ParticipantTileProps {
  participant: GroupCallParticipant
  isLocal: boolean
  layout: 'grid' | 'speaker'
  onClick?: () => void
  speakerScale?: number
  viewMode: 'grid' | 'speaker'
  speakerId: string | null
  stream?: MediaStream | null
}

export const ParticipantTile: React.FC<ParticipantTileProps> = ({
  participant,
  isLocal,
  layout,
  onClick,
  speakerScale = 1,
  viewMode,
  speakerId,
  stream,
}) => {
  const isSpeaking = participant.isSpeaking && !participant.isMuted
  const videoRef = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.srcObject = stream ?? null
    }
  }, [stream])

  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.muted = isLocal || participant.isMuted
    }
  }, [isLocal, participant.isMuted, stream])

  const hasVideo = participant.isScreenSharing || participant.isCameraOn

  return (
    <div
      className={`participant-tile ${layout} ${isLocal ? 'local' : ''} ${viewMode === 'speaker' && participant.userId === speakerId ? 'speaker' : ''}`}
      style={{
        transform: `scale(${speakerScale})`,
      } as React.CSSProperties}
      onClick={onClick}
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted={isLocal}
        className="participant-video"
        style={{ objectFit: 'cover', display: hasVideo ? 'block' : 'none' } as React.CSSProperties}
      />
      {!hasVideo && (
        <div className="participant-avatar">
          {participant.avatarUrl ? (
            <img src={participant.avatarUrl} alt={participant.displayName} />
          ) : (
            <span>{participant.displayName[0]?.toUpperCase()}</span>
          )}
        </div>
      )}

      {isSpeaking && <div className="speaking-ring" />}

      <div className="participant-overlay">
        <div className="participant-info">
          <span className={`participant-name ${isLocal ? 'local' : ''}`}>
            {participant.displayName} {isLocal ? '(Вы)' : ''}
          </span>
          {participant.isSpeaking && <span className="speaking-indicator" />}
        </div>

        <div className="participant-controls">
          {participant.isMuted && <span className="control-icon" title="Микрофон выключен">🔇</span>}
          {!participant.isCameraOn && !participant.isScreenSharing && <span className="control-icon" title="Камера выключена">📷</span>}
          {participant.isScreenSharing && <span className="control-icon" title="Демонстрация экрана">🖥</span>}
          {participant.role === 'creator' && <span className="control-icon" title="Создатель">👑</span>}
        </div>
      </div>
    </div>
  )
}
