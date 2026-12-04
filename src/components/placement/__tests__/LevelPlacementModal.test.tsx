import { describe, it, expect, vi, afterEach } from 'vitest'
import React from 'react'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import LevelPlacementModal from '../LevelPlacementModal'

describe('LevelPlacementModal — Fail-Closed Unavailable State', () => {
  afterEach(() => cleanup())

  it('renders placement test temporarily unavailable state cleanly and closes without crashing', () => {
    const onClose = vi.fn()
    render(<LevelPlacementModal isOpen={true} targetLevel="N4" onClose={onClose} />)

    expect(screen.getAllByText(/Placement test temporarily unavailable/i).length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: /Submit Answers/i })).toBeNull()

    const closeButtons = screen.getAllByRole('button', { name: /Close/i })
    expect(closeButtons.length).toBe(2)
    fireEvent.click(closeButtons[1])
    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
