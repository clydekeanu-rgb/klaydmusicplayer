import { Innertube, ClientType } from 'youtubei.js';

let ytMusicPromise: Promise<Innertube> | null = null;
let ytIosPromise: Promise<Innertube> | null = null;
let ytAndroidPromise: Promise<Innertube> | null = null;

export function getYtMusic(): Promise<Innertube> {
  if (!ytMusicPromise) {
    ytMusicPromise = Innertube.create({
      cache: undefined,
    }).catch((err: unknown) => {
      ytMusicPromise = null;
      throw err;
    });
  }
  return ytMusicPromise!;
}

export function getYtIos(): Promise<Innertube> {
  if (!ytIosPromise) {
    ytIosPromise = Innertube.create({
      client_type: ClientType.IOS,
      cache: undefined,
    }).catch((err: unknown) => {
      ytIosPromise = null;
      throw err;
    });
  }
  return ytIosPromise!;
}

export function getYtAndroid(): Promise<Innertube> {
  if (!ytAndroidPromise) {
    ytAndroidPromise = Innertube.create({
      client_type: ClientType.ANDROID,
      cache: undefined,
    }).catch((err: unknown) => {
      ytAndroidPromise = null;
      throw err;
    });
  }
  return ytAndroidPromise!;
}

export function getClientUserAgent(yt: Innertube): string {
  return yt.session?.context?.client?.userAgent || '';
}
