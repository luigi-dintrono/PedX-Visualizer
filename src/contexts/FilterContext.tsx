"use client"

import React, { createContext, useContext, useState, useCallback, useMemo } from 'react'
import { CityGlobeData, CityVideo } from '@/types/database'
import { filterParams } from '@/lib/filter-params'
import { useApi } from '@/lib/api'

export interface GranularFilters {
  includeExperimental: boolean
  // City Context
  continents: string[]
  countries: string[]
  population: [number, number]
  trafficMortality: [number, number]
  medianAge: [number, number]
  giniIndex: [number, number]
  
  // Environmental Context
  weather: string[]
  daytime: boolean | null
  crosswalkPresent: boolean | null
  sidewalkPresent: boolean | null
  avgRoadWidth: [number, number]
  trafficSignsDensity: [number, number]
  potholes: boolean | null
  cracks: boolean | null
  policeCar: boolean | null
  cones: boolean | null
  accident: boolean | null
  
  // Pedestrian Behavior
  riskyCrossing: boolean | null
  runRedLight: boolean | null
  crosswalkUse: boolean | null
  nearbyPedestrians: [number, number]
  crossingSpeed: [number, number]
  timeToStart: [number, number]
  
  // Demographics
  gender: string[]
  ageRange: [number, number]
  literacyRate: [number, number]
  avgHeight: [number, number]
  
  // Clothing & Accessories
  phoneUse: boolean | null
  backpack: boolean | null
  umbrella: boolean | null
  handbag: boolean | null
  suitcase: boolean | null
  shirtType: string[]
  bottomWear: string[]
  dressType: string[]
  
  // Vehicles
  vehiclePresence: boolean | null
  car: [number, number]
  bus: [number, number]
  truck: [number, number]
  motorbike: [number, number]
  bicycle: [number, number]
}

interface FilterState {
  selectedCity: string | null
  selectedMetrics: string[]
  granularFilters: GranularFilters
  cityData: CityGlobeData[]
  filteredCityData: CityGlobeData | null
  // Serialized filters and metric; every cohort request carries exactly this.
  cohortQuery: string
  // Videos of the selected city — fetched ONCE here and shared by the Globe (markers)
  // and InfoSidebar (list), which previously each issued their own request.
  cityVideos: CityVideo[]
  loading: boolean
  error: string | null
}

interface FilterContextType extends FilterState {
  setSelectedCity: (city: string | null) => void
  setSelectedMetrics: (metrics: string[]) => void
  setGranularFilters: (filters: GranularFilters) => void
  updateGranularFilter: <K extends keyof GranularFilters>(key: K, value: GranularFilters[K]) => void
  resetGranularFilters: () => void
  refreshData: () => void
}

const FilterContext = createContext<FilterContextType | undefined>(undefined)

// Stable, so "no data yet" does not look like a change to effects that depend on it.
const NO_CITIES: CityGlobeData[] = []
const NO_VIDEOS: CityVideo[] = []

const DEFAULT_GRANULAR_FILTERS: GranularFilters = {
  includeExperimental: false,
  continents: [],
  countries: [],
  population: [0, 50000000],
  trafficMortality: [0, 20],
  medianAge: [0, 80],
  giniIndex: [0, 100],
  weather: [],
  daytime: null,
  crosswalkPresent: null,
  sidewalkPresent: null,
  avgRoadWidth: [0, 50],
  trafficSignsDensity: [0, 1],
  potholes: null,
  cracks: null,
  policeCar: null,
  cones: null,
  accident: null,
  riskyCrossing: null,
  runRedLight: null,
  crosswalkUse: null,
  nearbyPedestrians: [0, 20],
  crossingSpeed: [0, 5],
  timeToStart: [0, 30],
  gender: [],
  ageRange: [0, 100],
  literacyRate: [0, 100],
  avgHeight: [140, 200],
  phoneUse: null,
  backpack: null,
  umbrella: null,
  handbag: null,
  suitcase: null,
  shirtType: [],
  bottomWear: [],
  dressType: [],
  vehiclePresence: null,
  car: [0, 500],
  bus: [0, 100],
  truck: [0, 100],
  motorbike: [0, 200],
  bicycle: [0, 300],
}

export function FilterProvider({ children }: { children: React.ReactNode }) {
  const [selectedCity, setSelectedCity] = useState<string | null>(null)
  const [selectedMetrics, setSelectedMetrics] = useState<string[]>([])
  const [granularFilters, setGranularFilters] = useState<GranularFilters>(DEFAULT_GRANULAR_FILTERS)
  const cohortQuery = useMemo(() => filterParams(granularFilters, selectedMetrics[0]).toString(), [granularFilters, selectedMetrics])

  const { data: cities, error: citiesError, isLoading: loading, mutate } = useApi<CityGlobeData[]>(`/api/cities?${cohortQuery}`)
  const cityData = cities ?? NO_CITIES
  const error = citiesError?.message ?? null
  const filteredCityData = useMemo(() => cityData.find(city => String(city.id) === selectedCity) || null, [cityData, selectedCity])
  const { data: videos } = useApi<CityVideo[]>(selectedCity && `/api/cities/${encodeURIComponent(selectedCity)}/videos?limit=100&${cohortQuery}`)
  const cityVideos = videos ?? NO_VIDEOS

  // Stable callbacks so the memoized context value below only changes when actual
  // state changes — otherwise every provider render re-rendered every consumer.
  const refreshData = useCallback(() => { void mutate() }, [mutate])

  const updateGranularFilter = useCallback(<K extends keyof GranularFilters>(key: K, value: GranularFilters[K]) => {
    setGranularFilters(prev => ({ ...prev, [key]: value }))
  }, [])

  const resetGranularFilters = useCallback(() => {
    setGranularFilters(DEFAULT_GRANULAR_FILTERS)
  }, [])

  const value: FilterContextType = useMemo(() => ({
    selectedCity,
    selectedMetrics,
    granularFilters,
    cityData,
    filteredCityData,
    cohortQuery,
    cityVideos,
    loading,
    setSelectedCity,
    setSelectedMetrics,
    setGranularFilters,
    updateGranularFilter,
    resetGranularFilters,
    refreshData,
    error,
  }), [
    selectedCity,
    selectedMetrics,
    granularFilters,
    cityData,
    filteredCityData,
    cohortQuery,
    cityVideos,
    loading,
    updateGranularFilter,
    resetGranularFilters,
    refreshData,
    error,
  ])

  return <FilterContext.Provider value={value}>{children}</FilterContext.Provider>
}

export function useFilter() {
  const context = useContext(FilterContext)
  if (context === undefined) {
    throw new Error('useFilter must be used within a FilterProvider')
  }
  return context
}
