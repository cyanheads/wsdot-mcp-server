/**
 * @fileoverview Domain types for the WSDOT Traffic API.
 * @module services/traffic/types
 */

/** Raw travel restriction from upstream API (WSDOT `TravelRestriction`). */
export interface RawTravelRestriction {
  RestrictionText?: string | null;
  TravelDirection?: string | null;
}

/** Raw mountain pass condition from upstream API. */
export interface RawMountainPass {
  /** WCF `/Date(ms±offset)/` string — decoded to ISO 8601 during normalization. */
  DateUpdated?: string | null;
  ElevationInFeet?: number | null;
  Latitude?: number | null;
  Longitude?: number | null;
  MountainPassId?: number | null;
  MountainPassName?: string | null;
  RestrictionOne?: RawTravelRestriction | null;
  RestrictionTwo?: RawTravelRestriction | null;
  RoadCondition?: string | null;
  TemperatureInFahrenheit?: number | null;
  TravelAdvisoryActive?: boolean | null;
  WeatherCondition?: string | null;
}

/** Normalized travel restriction (traction/chain requirement). */
export interface TravelRestriction {
  text?: string;
  travelDirection?: string;
}

/** Normalized mountain pass condition. Identity is optional too — never fabricated when absent. */
export interface MountainPass {
  dateUpdated?: string;
  elevation?: number;
  latitude?: number;
  longitude?: number;
  mountainPassId?: number;
  mountainPassName?: string;
  restrictionOne?: TravelRestriction;
  restrictionTwo?: TravelRestriction;
  roadCondition?: string;
  temperatureInFahrenheit?: number;
  travelAdvisoryActive?: boolean;
  weatherCondition?: string;
}

/**
 * Raw roadway location from upstream API. An unpopulated location (the end point of a point alert)
 * arrives with MilePost, Latitude, and Longitude all 0 — placeholders dropped during normalization.
 */
export interface RawRoadwayLocation {
  Direction?: string | null;
  Latitude?: number | null;
  Longitude?: number | null;
  MilePost?: number | null;
  RoadName?: string | null;
}

/** Raw highway alert from upstream API. */
export interface RawHighwayAlert {
  AlertID?: number | null;
  County?: string | null;
  EndRoadwayLocation?: RawRoadwayLocation | null;
  EndTime?: string | null;
  EventCategory?: string | null;
  EventStatus?: string | null;
  ExtendedDescription?: string | null;
  HeadlineDescription?: string | null;
  LastUpdatedTime?: string | null;
  Priority?: string | null;
  Region?: string | null;
  StartRoadwayLocation?: RawRoadwayLocation | null;
  StartTime?: string | null;
}

/** Normalized roadway location. */
export interface RoadwayLocation {
  direction?: string;
  latitude?: number;
  longitude?: number;
  milePost?: number;
  roadName?: string;
}

/** Normalized highway alert. */
export interface HighwayAlert {
  alertId?: number;
  county?: string;
  endRoadwayLocation?: RoadwayLocation;
  endTime?: string;
  eventCategory?: string;
  eventStatus?: string;
  extendedDescription?: string;
  headlineDescription?: string;
  lastUpdatedTime?: string;
  priority?: string;
  region?: string;
  startRoadwayLocation?: RoadwayLocation;
  startTime?: string;
}

/** Raw road time point from upstream API. */
export interface RawRoadTimePoint {
  Description?: string | null;
  Direction?: string | null;
  Latitude?: number | null;
  Longitude?: number | null;
  MilePost?: number | null;
  RoadName?: string | null;
}

/** Raw travel time entry from upstream API. */
export interface RawTravelTime {
  /** Minutes; WSDOT emits 0 for a corridor it is not measuring (dropped during normalization). */
  AverageTime?: number | null;
  /** Minutes; WSDOT emits 0 for a corridor it is not measuring (dropped during normalization). */
  CurrentTime?: number | null;
  Description?: string | null;
  Distance?: number | null;
  EndPoint?: RawRoadTimePoint | null;
  Name?: string | null;
  StartPoint?: RawRoadTimePoint | null;
  TimeUpdated?: string | null;
  TravelTimeID?: number | null;
}

/** Normalized road time point. */
export interface RoadTimePoint {
  description?: string;
  direction?: string;
  latitude?: number;
  longitude?: number;
  milePost?: number;
  roadName?: string;
}

/** Normalized travel time corridor. */
export interface TravelTime {
  /** Absent when WSDOT reports no measurement — e.g. a reversible express lane closed this way. */
  averageTimeInMinutes?: number;
  /** Absent when WSDOT reports no measurement — e.g. a reversible express lane closed this way. */
  currentTimeInMinutes?: number;
  description?: string;
  distanceInMiles?: number;
  endPoint?: RoadTimePoint;
  name?: string;
  startPoint?: RoadTimePoint;
  timeUpdated?: string;
  travelTimeId?: number;
}

/** Raw toll rate from upstream API. */
export interface RawTollRate {
  CurrentMessage?: string | null;
  CurrentToll?: number | null;
  EndLatitude?: number | null;
  EndLocationName?: string | null;
  EndLongitude?: number | null;
  EndMilepost?: number | null;
  StartLatitude?: number | null;
  StartLocationName?: string | null;
  StartLongitude?: number | null;
  StartMilepost?: number | null;
  StateRoute?: string | null;
  TimeUpdated?: string | null;
  TravelDirection?: string | null;
  TripName?: string | null;
}

/** Normalized toll rate. */
export interface TollRate {
  endLatitude?: number;
  endLocationName?: string;
  endLongitude?: number;
  endMilepost?: number;
  message?: string;
  startLatitude?: number;
  startLocationName?: string;
  startLongitude?: number;
  startMilepost?: number;
  stateRoute?: string;
  timeUpdated?: string;
  tollRateInDollars?: number;
  travelDirection?: string;
  tripName?: string;
}

/**
 * Raw trip-level toll entry returned by `GetTollTripRatesAsJson` and
 * `GetTripRatesByDateAsJson`. Unlike `RawTollRate.CurrentToll` (cents), `Toll` here is already
 * in US dollars.
 */
export interface RawTollTripRate {
  /** Dynamic sign text (`"$1.00"`, `"FREE"`, or `""` when no rate is posted). */
  Message?: string | null;
  /** WCF `/Date(ms±offset)/` string for when the sign text last changed. */
  MessageUpdateTime?: string | null;
  /** Toll rate in US dollars. */
  Toll?: number | null;
  TripName?: string | null;
}

/**
 * Raw version snapshot returned by `GetTollTripRatesAsJson` (single object) and
 * `GetTripRatesByDateAsJson` (array of versions, newest first).
 */
export interface RawTollTripRateVersion {
  /** WCF `/Date(ms±offset)/` string for when this rate version was set. */
  LastUpdated?: string | null;
  Trips?: RawTollTripRate[] | null;
  Version?: number | null;
}

/** Outcome of the companion `GetTollTripRatesAsJson` sign-message read. */
export type TollTripRatesStatus = { kind: 'read' } | { detail: string; kind: 'unavailable' };

/** Result of `TrafficApiService.getTollRates`: current rates plus companion trip-rates status. */
export interface TollRatesResult {
  rates: TollRate[];
  tripRates: TollTripRatesStatus;
}

/** Static route and endpoint metadata for one toll `TripName`, cached from `GetTollRatesAsJson`. */
export interface TollTripMetadata {
  readonly endLocationName?: string;
  readonly startLocationName?: string;
  readonly stateRoute?: string;
  readonly travelDirection?: string;
  readonly tripName: string;
}

/** One historical toll rate observation for a trip at a specific version snapshot. */
export interface TollRateHistoryEntry {
  endLocationName?: string;
  message?: string;
  setAt?: string;
  setAtLocal?: string;
  startLocationName?: string;
  stateRoute?: string;
  tollRateInDollars?: number;
  travelDirection?: string;
  tripName?: string;
  version?: number;
}

/** Outcome of the cached `GetTollRatesAsJson` metadata read during a history query. */
export type TollMetadataStatus = { kind: 'read' } | { detail: string; kind: 'unavailable' };

/** Result of `TrafficApiService.getTollRateHistory` for one 1-hour upstream window. */
export interface TollRateHistoryResult {
  /** Normalized rows in the 1-hour window, sorted ascending by `setAt`, `version`, `tripName`. */
  entries: TollRateHistoryEntry[];
  /** Parsed start of the queried 1-hour window (epoch ms). */
  fromMs: number;
  /** Distinct bare route numbers known from cached metadata (for unmatched-route notices). */
  knownRoutes: readonly string[];
  /** Highest version `LastUpdated` timestamp seen in the window (epoch ms), when any version had one. */
  latestSetAtMs?: number;
  /** Whether static trip metadata was available for route/location enrichment. */
  metadata: TollMetadataStatus;
  /** Number of upstream version snapshots returned in the window. */
  upstreamVersionCount: number;
  /** End of the queried 1-hour window (`fromMs + 1 hour`, epoch ms). */
  windowEndMs: number;
}

/** Raw border crossing location from upstream API. */
export interface RawBorderCrossingLocation {
  /** Readable crossing/lane name, e.g. "I-5 General Purpose", "I-5 Nexus Lane". */
  Description?: string | null;
  Direction?: string | null;
  Latitude?: number | null;
  Longitude?: number | null;
  MilePost?: number | null;
  RoadName?: string | null;
}

/** Raw border crossing from upstream API. */
export interface RawBorderCrossing {
  BorderCrossingLocation?: RawBorderCrossingLocation | null;
  CrossingName?: string | null;
  /** WCF `/Date(ms±offset)/` string — decoded to ISO 8601 during normalization. */
  Time?: string | null;
  /** Wait in minutes; WSDOT emits -1 when the crossing reports no data (dropped during normalization). */
  WaitTime?: number | null;
}

/** Normalized border crossing. */
export interface BorderCrossing {
  crossingName?: string;
  location?: {
    description?: string;
    roadName?: string;
    direction?: string;
    milePost?: number;
    latitude?: number;
    longitude?: number;
  };
  updateTime?: string;
  waitTimeInMinutes?: number;
}

/** Raw camera location nested object from upstream API. */
export interface RawCameraLocation {
  Direction?: string | null;
  Latitude?: number | null;
  Longitude?: number | null;
  MilePost?: number | null;
  RoadName?: string | null;
}

/** Raw camera from upstream API. */
export interface RawCamera {
  CameraID?: number | null;
  CameraLocation?: RawCameraLocation | null;
  /** Who owns the image ("City of Seattle", "WSDOT Aviation"); blank or absent on most WSDOT cameras. */
  CameraOwner?: string | null;
  Description?: string | null;
  ImageHeight?: number | null;
  ImageURL?: string | null;
  ImageWidth?: number | null;
  IsActive?: boolean | null;
  /** The owner's web page, paired with `CameraOwner`. */
  OwnerURL?: string | null;
  Region?: string | null;
  Title?: string | null;
}

/** Normalized camera. */
export interface Camera {
  cameraId?: number;
  description?: string;
  direction?: string;
  imageHeight?: number;
  imageUrl?: string;
  imageWidth?: number;
  latitude?: number;
  longitude?: number;
  /** Whole-number feed milepost. Omitted when the feed uses this field for an airport list position. */
  milePost?: number;
  owner?: string;
  ownerUrl?: string;
  region?: string;
  roadName?: string;
  title?: string;
  /** The milepost written in the title, usually WSDOT's decimal posted milepost; can differ from `milePost`. */
  titleMilePost?: number;
}
