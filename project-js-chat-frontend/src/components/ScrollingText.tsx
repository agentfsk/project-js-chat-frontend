import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react'

type ScrollingTextProps = {
  text: string
  className?: string
}

const SCROLL_SPEED_PX_PER_SEC = 28
const MIN_SCROLL_DURATION_SEC = 3

function ScrollingText({ text, className }: ScrollingTextProps) {
  const wrapRef = useRef<HTMLSpanElement>(null)
  const innerRef = useRef<HTMLSpanElement>(null)
  const [distance, setDistance] = useState(0)

  useLayoutEffect(() => {
    const wrap = wrapRef.current
    const inner = innerRef.current
    if (!wrap || !inner) return

    const measure = () => {
      setDistance(Math.max(0, Math.ceil(inner.scrollWidth - wrap.clientWidth)))
    }
    measure()

    const observer = new ResizeObserver(measure)
    observer.observe(wrap)
    observer.observe(inner)
    return () => observer.disconnect()
  }, [text])

  const scrolling = distance > 0
  const duration = Math.max(MIN_SCROLL_DURATION_SEC, distance / SCROLL_SPEED_PX_PER_SEC)
  const style = scrolling
    ? ({
        '--marquee-distance': `${distance}px`,
        '--marquee-duration': `${duration}s`,
      } as CSSProperties)
    : undefined

  return (
    <span
      ref={wrapRef}
      className={`scrolling-text${scrolling ? ' is-scrolling' : ''}${className ? ` ${className}` : ''}`}
      style={style}
    >
      <span ref={innerRef} className="scrolling-text-inner" title={text}>
        {text}
      </span>
    </span>
  )
}

export default ScrollingText
