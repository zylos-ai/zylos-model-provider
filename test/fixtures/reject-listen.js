import { Server } from 'node:net';

Server.prototype.listen = () => {
  throw new Error('The disabled provider attempted to listen');
};
