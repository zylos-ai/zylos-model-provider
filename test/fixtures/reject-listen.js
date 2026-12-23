import { Server } from 'node:net';

Server.prototype.listen = () => {
  throw new Error('The provider attempted to listen');
};
