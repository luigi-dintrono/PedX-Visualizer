"use client"

import { useState } from "react"
import { Slider } from "@/components/ui/slider"

interface RangeFilterProps {
  label: string
  value: [number, number]
  onCommit: (value: [number, number]) => void
  min: number
  max: number
  step: number
  format: (value: number) => string
  disabled?: boolean
}

// The labels follow the thumb while it moves. The filter changes once, on release, because
// every change of the filter queries the database.
export function RangeFilter({ label, value, onCommit, min, max, step, format, disabled }: RangeFilterProps) {
  const [draft, setDraft] = useState<number[] | null>(null)
  const shown = draft ?? value
  return (
    <div>
      <label className="text-xs font-medium text-muted-foreground">{label}</label>
      <div className="px-2">
        <Slider
          aria-label={label}
          value={shown}
          disabled={disabled}
          onValueChange={setDraft}
          onValueCommit={next => { setDraft(null); onCommit([next[0], next[1]]) }}
          min={min}
          max={max}
          step={step}
          className="w-full"
        />
        <div className="flex justify-between text-xs text-muted-foreground mt-1">
          <span>{format(shown[0])}</span>
          <span>{format(shown[1])}</span>
        </div>
      </div>
    </div>
  )
}
