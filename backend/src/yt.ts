import { Innertube, ClientType } from 'youtubei.js';

let ytMusicPromise: Promise<Innertube> | null = null;
let ytVisionOsPromise: Promise<Innertube> | null = null;
let ytIosPromise: Promise<Innertube> | null = null;
let ytAndroidVrPromise: Promise<Innertube> | null = null;
let ytAndroidPromise: Promise<Innertube> | null = null;
let ytTvPromise: Promise<Innertube> | null = null;

function createClient(clientType?: ClientType): Promise<Innertube> {
  return Innertube.create({
    ...(clientType ? { client_type: clientType } : {}),
    cache: undefined,
  });
}

export function getYtMusic(): Promise<Innertube> {
  if (!ytMusicPromise) {
    ytMusicPromise = createClient().catch((err: unknown) => {
      ytMusicPromise = null;
      throw err;
    });
  }
  return ytMusicPromise!;
}

export function getYtVisionOs(): Promise<Innertube> {
  if (!ytVisionOsPromise) {
    ytVisionOsPromise = createClient(ClientType.VISIONOS).catch((err: unknown) => {
      ytVisionOsPromise = null;
      throw err;
    });
  }
  return ytVisionOsPromise!;
}

export function getYtIos(): Promise<Innertube> {
  if (!ytIosPromise) {
    ytIosPromise = createClient(ClientType.IOS).catch((err: unknown) => {
      ytIosPromise = null;
      throw err;
    });
  }
  return ytIosPromise!;
}

export function getYtAndroidVr(): Promise<Innertube> {
  if (!ytAndroidVrPromise) {
    ytAndroidVrPromise = createClient(ClientType.ANDROID_VR).catch((err: unknown) => {
      ytAndroidVrPromise = null;
      throw err;
    });
  }
  return ytAndroidVrPromise!;
}

export function getYtAndroid(): Promise<Innertube> {
  if (!ytAndroidPromise) {
    ytAndroidPromise = createClient(ClientType.ANDROID).catch((err: unknown) => {
      ytAndroidPromise = null;
      throw err;
    });
  }
  return ytAndroidPromise!;
}

export function getYtTv(): Promise<Innertube> {
  if (!ytTvPromise) {
    ytTvPromise = createClient(ClientType.TV).catch((err: unknown) => {
      ytTvPromise = null;
      throw err;
    });
  }
  return ytTvPromise!;
}

export function getClientUserAgent(yt: Innertube): string {
  return yt.session?.context?.client?.userAgent || '';
}
