import { useId } from 'react'
import type { Kind } from '../platform/api'
import { resourceGlyph } from './ui'

/** A larger, isometric version of the three layers on the app mark. */
export function LayerMark({ kind, category }: { kind: Kind; category: string }) {
  const Glyph = resourceGlyph(kind, category)
  const id = useId()
  const paint = (name: string) => 'url(#' + id + name + ')'
  return (
    <svg
      className={'layer-mark ' + kind}
      data-topic={category}
      viewBox="0 0 340 224"
      fill="none"
      aria-hidden="true"
    >
      <defs>
        <pattern id={id + 'dots'} width="14" height="14" patternUnits="userSpaceOnUse">
          <circle cx="7" cy="7" r=".9" fill="currentColor" />
        </pattern>
        <radialGradient id={id + 'glow'}>
          <stop stopColor="currentColor" stopOpacity=".25" />
          <stop offset="1" stopColor="currentColor" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={id + 'edge'}>
          <stop stopColor="currentColor" />
          <stop offset=".05" stopColor="white" stopOpacity=".5" />
          <stop offset=".11" stopColor="currentColor" />
          <stop offset=".46" stopColor="currentColor" />
          <stop offset=".5" stopColor="white" stopOpacity=".45" />
          <stop offset=".56" stopColor="currentColor" />
          <stop offset="1" stopColor="currentColor" stopOpacity=".6" />
        </linearGradient>
        <linearGradient id={id + 'lid'} x1="0" y1="0" x2=".75" y2="1">
          <stop stopColor="white" />
          <stop offset=".54" stopColor="white" stopOpacity=".92" />
          <stop offset="1" stopColor="white" stopOpacity=".55" />
        </linearGradient>
        <linearGradient id={id + 'glass'} x2=".9" y2=".75">
          <stop stopColor="white" stopOpacity=".75" />
          <stop offset="1" stopColor="currentColor" stopOpacity=".35" />
        </linearGradient>
        <path
          id={id + 'plate'}
          d="M-79 -6 -12 -42 Q0 -48 12 -42 L79 -6 Q91 0 79 6 L12 42 Q0 48 -12 42 L-79 6 Q-91 0 -79 -6Z"
        />
        <path
          id={id + 'side'}
          d="M-85 0 Q-85 3 -79 6 L-12 42 Q0 48 12 42 L79 6 Q85 3 85 0 V9 Q85 12 79 15 L12 51 Q0 57 -12 51 L-79 15 Q-85 12 -85 9Z"
        />
      </defs>
      <path d="M0 0H340V224H0Z" fill={paint('dots')} opacity=".23" />
      <g stroke="currentColor" strokeWidth="1.1" opacity=".42">
        <path d="M0 155 84 110M252 60l70-38M16 63l74 40m155 31 78 42" strokeDasharray="3 4" />
        <path d="M0 120h30q5 0 11-3l30-16h42m132 17h17q7 0 12-4l18-12q5-3 11-3h37M39 202l40-23q6-3 12-3h45M213 46h39l47 25h41" />
        <circle cx="70" cy="101" r="3" fill="currentColor" />
        <circle cx="273" cy="115" r="3" fill="currentColor" />
        <circle cx="102" cy="176" r="3" fill="currentColor" />
      </g>
      <g transform="translate(170,145)">
        <ellipse cy="27" rx="119" ry="53" fill={paint('glow')} />
        {[0, -35, -70].map((y, i) => (
          <g key={y} transform={'translate(0 ' + y + ')'}>
            <use href={'#' + id + 'side'} fill="currentColor" fillOpacity={i === 0 ? 1 : 0.5} />
            <use href={'#' + id + 'side'} fill={paint('edge')} opacity={i === 2 ? 0.4 : 0.82} />
            <use href={'#' + id + 'plate'} fill="currentColor" fillOpacity={i === 0 ? 1 : 0.6} />
            <use
              href={'#' + id + 'plate'}
              fill={paint(i === 2 ? 'lid' : 'glass')}
              stroke="currentColor"
              strokeOpacity=".55"
            />
            <use href={'#' + id + 'plate'} transform="scale(.97)" stroke="white" strokeOpacity=".73" />
            <path
              d="m33 38 13-7m4-2 4-2"
              stroke="white"
              strokeWidth="2"
              strokeLinecap="round"
              opacity=".88"
            />
          </g>
        ))}
        <g transform="translate(0,-70) matrix(1.25 0 -.15 .83 0 0)">
          <Glyph x={-24} y={-24} width={48} height={48} strokeWidth={2.3} />
        </g>
      </g>
    </svg>
  )
}
