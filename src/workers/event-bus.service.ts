import { Injectable } from '@nestjs/common';
import { EventEmitter } from 'events';
import { PubSub } from 'graphql-subscriptions';

@Injectable()
export class EventBusService extends EventEmitter {
  private readonly pubSub = new PubSub();

  emit(event: string, payload: unknown): boolean {
    void this.pubSub.publish(event, payload);
    return super.emit(event, payload);
  }

  on(event: string, listener: (payload: unknown) => void): this {
    return super.on(event, listener);
  }

  asyncIterator<T>(event: string): AsyncIterator<T> {
    return (this.pubSub as unknown as { asyncIterableIterator: (e: string) => AsyncIterator<T> }).asyncIterableIterator(event);
  }
}
