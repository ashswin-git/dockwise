FROM node:latest AS build
WORKDIR app
ENV API_TOKEN="example-not-a-real-token"
ARG DB_PASSWORD=example-password

RUN apt-get update && apt-get install -y curl git
RUN apt-get upgrade -y
RUN curl -fsSL https://example.com/install.sh | sh
RUN sudo npm install -g npm

COPY . .
RUN npm install
ADD config.json /app/config.json

FROM node
COPY --from=build /app /app
EXPOSE 3000 70000 53/http
CMD node server.js
